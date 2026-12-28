const crypto = require('crypto');
const Booking = require('../models/Booking');
const Car = require('../models/Car');
const City = require('../models/City');
const Coupon = require('../models/Coupon');
const Blog = require('../models/Blog');
const User = require('../models/User');
const UserDocument = require('../models/UserDocument');
const UserFavorite = require('../models/UserFavorite');
const { sendOtpSms } = require('../services/sms');

const { ok, fail, fmtIst, parseAppDate, durationText, mobile10, isValidMobile, str, rupees } = require('./util');
const { signMobileToken, userFromToken, LOGIN_AGAIN } = require('./token');
const otpStore = require('./otpStore');
const uploader = require('./uploader');
const mappers = require('./mappers');
const { calculateFare, generateBookingId, payableOf } = require('./fare');
const { MobileCheckout, ensureMid, nextMid } = require('./MobileCheckout');
const payments = require('./payments');

const ACTIVE_BOOKING_STATUSES = ['confirmed', 'active'];
const isReal = (m) => !!m && !String(m).startsWith('google_') && !String(m).startsWith('admin_');

// ── helpers ───────────────────────────────────────────────────────────────────

const loadDocs = (userId) => UserDocument.findOne({ userId });

// ids of cars that overlap [start, end] with a confirmed/active booking
const bookedCarIds = async (carIds, start, end) => {
  const rows = await Booking.find({
    carId: { $in: carIds },
    status: { $in: ACTIVE_BOOKING_STATUSES },
    isDeleted: { $ne: true },
    startTime: { $lt: end },
    endTime: { $gt: start },
  }).select('carId');
  return new Set(rows.map((b) => String(b.carId)));
};

const topCarIds = async (limit = 8) => {
  const rows = await Booking.aggregate([
    { $match: { status: { $in: ['confirmed', 'completed', 'active'] }, isDeleted: { $ne: true } } },
    { $group: { _id: '$carId', n: { $sum: 1 } } },
    { $sort: { n: -1 } },
    { $limit: limit },
  ]);
  return new Set(rows.map((r) => String(r._id)));
};

const activeCars = (extra = {}) =>
  Car.find({ isActive: true, isDeleted: { $ne: true }, ...extra }).populate('cityId', 'name pickupLocations deliveryCharge');

const favouritesOf = async (userId) => {
  if (!userId) return new Set();
  const rows = await UserFavorite.find({ userId }).select('carId');
  return new Set(rows.map((f) => String(f.carId)));
};

const validCouponFor = async (code) => {
  if (!code) return null;
  return Coupon.findOne({
    code: String(code).trim().toUpperCase(),
    isActive: true,
    validFrom: { $lte: new Date() },
    validUntil: { $gte: new Date() },
  });
};

const couponProblem = (coupon, cityId) => {
  if (!coupon) return 'Invalid or expired coupon';
  if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) return 'Coupon usage limit reached';
  if (cityId && coupon.applicableCities && coupon.applicableCities.length > 0) {
    const applicable = coupon.applicableCities.map((id) => String(id));
    if (!applicable.includes(String(cityId))) return 'Coupon not applicable for this city';
  }
  return null;
};

// ── auth ──────────────────────────────────────────────────────────────────────

// POST login — send OTP. `data` must always be a multi-word string.
const login = async (req, res) => {
  const mobile = mobile10(req.body.mobile);
  if (!isValidMobile(mobile)) return fail(res, 'Invalid mobile number', 'Please enter a valid mobile number');
  try {
    const gate = await otpStore.canSend(mobile);
    if (!gate.allowed) return fail(res, gate.reason, gate.reason.includes(' ') ? gate.reason : 'Please try again later');
    const otp = String(crypto.randomInt(100000, 1000000));
    await otpStore.saveOtp(mobile, otp);
    const sms = await sendOtpSms(mobile, otp);
    if (sms && sms.success === false) return fail(res, 'Could not send OTP', 'Could not send OTP, please try again');
    // NEVER return the OTP (the old API did, which let anyone log in as any number).
    return ok(res, 'OTP sent', 'OTP sent successfully');
  } catch (e) {
    console.error('[mobileApi] login error:', e.message);
    return fail(res, 'Could not send OTP', 'Could not send OTP, please try again');
  }
};

// POST verifyotp — verify and log in (creates the customer on first login)
const verifyotp = async (req, res) => {
  const mobile = mobile10(req.body.mobile);
  const otp = String(req.body.otp === undefined || req.body.otp === null ? '' : req.body.otp).replace(/\D/g, '').padStart(6, '0');
  if (!isValidMobile(mobile) || otp.length !== 6) return fail(res, 'Invalid OTP', null);
  try {
    const verdict = await otpStore.checkOtp(mobile, otp);
    if (verdict === 'expired') return fail(res, 'OTP expired. Please request a new one', null);
    if (verdict === 'locked') return fail(res, 'Too many wrong attempts. Please request a new OTP', null);
    if (verdict !== 'ok') return fail(res, 'Invalid OTP', null);

    let user = await User.findOne({ mobile });
    if (user && user.isDeleted) {
      // Same handling as the website: free the number and start a fresh account.
      user.mobile = `deleted_${mobile}_${Date.now()}`;
      await user.save();
      user = null;
    }
    if (user && user.isBlocked) return fail(res, 'Your account has been blocked. Please contact support', null);
    if (!user) {
      // Placeholder name, exactly like the website; the app sees name=null and opens Create Profile.
      user = await User.create({ mobile, name: `User ${mobile.slice(-4)}`, isVerified: true });
    } else {
      user.isVerified = true;
      user.lastLogin = new Date();
      await user.save();
    }
    const token = signMobileToken(user._id);
    return ok(res, 'Login successful', mappers.userToApp(user, token, await loadDocs(user._id)));
  } catch (e) {
    console.error('[mobileApi] verifyotp error:', e.message);
    return fail(res, 'Login failed. Please try again', null);
  }
};

// POST updateprofile
const updateprofile = async (req, res) => {
  const user = req.mUser;
  const b = req.body;
  try {
    const name = str(b.name);
    if (name) {
      if (name.length > 60) return fail(res, 'Name is too long', null);
      user.name = name;
    }
    if (b.email !== undefined) {
      const email = str(b.email).toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 'Please enter a valid email address', null);
      if (email && email !== (user.email || '').toLowerCase()) {
        const clash = await User.findOne({ email, _id: { $ne: user._id }, isDeleted: { $ne: true } });
        if (clash) return fail(res, 'This email is already used by another account', null);
      }
      user.email = email || undefined;
    }
    if (b.address !== undefined) {
      const address = str(b.address);
      if (address.length > 100) return fail(res, 'Address must be 100 characters or less', null);
      user.address = address;
    }
    // full_path_image: data-URI = new photo; URL/null = keep the old one.
    if (uploader.isNewUpload(b.full_path_image)) {
      const up = await uploader.uploadDataUri(b.full_path_image, 'profile');
      if (up.error) return fail(res, up.error, null);
      user.profilePic = up.url;
    }
    await user.save();
    const token = signMobileToken(user._id);
    return ok(res, 'Profile updated', mappers.userToApp(user, token, await loadDocs(user._id)));
  } catch (e) {
    if (e && e.code === 11000) return fail(res, 'This email is already used by another account', null);
    console.error('[mobileApi] updateprofile error:', e.message);
    return fail(res, 'Could not update profile', null);
  }
};

// POST uploaddoc — Aadhaar front/back and driving licence
const uploaddoc = async (req, res) => {
  const user = req.mUser;
  const b = req.body;
  try {
    const map = [
      ['aadhar_front', ['aadhaar', 'front']],
      ['aadhar_back', ['aadhaar', 'back']],
      ['driving_lic', ['dl', 'front']],
    ];
    const sent = map.filter(([key]) => uploader.isNewUpload(b[key]));
    if (!sent.length) return fail(res, 'Please select a document to upload', null);

    // Upload everything first; only then write (all or nothing).
    const urls = {};
    for (const [key] of sent) {
      const up = await uploader.uploadDataUri(b[key], `docs/${user._id}`);
      if (up.error) return fail(res, up.error, null);
      urls[key] = up.url;
    }

    let docs = await UserDocument.findOne({ userId: user._id });
    if (!docs) docs = new UserDocument({ userId: user._id });
    for (const [key, [section, side]] of map) {
      if (!urls[key]) continue;
      docs[section][side] = urls[key];
      docs[section].status = 'pending'; // a changed document must be verified again
    }
    await docs.save();
    if (user.kycStatus !== 'pending') {
      user.kycStatus = 'pending';
      await user.save();
    }
    return ok(res, 'Documents uploaded', {
      aadhar_front: (docs.aadhaar && docs.aadhaar.front) || null,
      aadhar_back: (docs.aadhaar && docs.aadhaar.back) || null,
      driving_lic: (docs.dl && docs.dl.front) || null,
      others: '',
    });
  } catch (e) {
    console.error('[mobileApi] uploaddoc error:', e.message);
    return fail(res, 'Could not upload documents', null);
  }
};

// ── browse ────────────────────────────────────────────────────────────────────

// GET dashboard — public, no token
const dashboard = async (req, res) => {
  try {
    const now = new Date();
    const [cities, cars, blogs, coupons, top] = await Promise.all([
      City.find({ isActive: true }).sort({ name: 1 }),
      activeCars().sort({ createdAt: -1 }),
      Blog.find({ isPublished: true, isDeleted: { $ne: true } }).sort({ publishedAt: -1, createdAt: -1 }).limit(20),
      Coupon.find({ isActive: true, validFrom: { $lte: now }, validUntil: { $gte: now }, discountType: 'percentage' }).sort({ discountValue: -1 }),
      topCarIds(8),
    ]);
    const ctx = { topIds: top };
    return ok(res, 'ok', {
      city: cities.map(mappers.cityToApp),
      car: cars.map((c) => mappers.carToApp(c, ctx)),
      blog: blogs.map(mappers.blogToApp),
      coupon: coupons.filter((c) => !c.usageLimit || c.usedCount < c.usageLimit).map(mappers.couponToApp),
    });
  } catch (e) {
    console.error('[mobileApi] dashboard error:', e.message);
    return fail(res, 'Could not load', { city: [], car: [], blog: [], coupon: [] });
  }
};

// POST carslist — search with availability and fare for the requested period
const carslist = async (req, res) => {
  try {
    const b = req.body;
    const user = await userFromToken(b.token); // optional here: guests can search
    const query = {};
    const fuel = str(b.fuel);
    if (fuel) query.fuel = new RegExp(`^${fuel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const seats = Number(str(b.seats));
    if (seats) query.seats = seats;
    const type = mappers.typeFromApp(b.car_type);
    if (type) query.type = new RegExp(`^${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const trans = mappers.transmissionFromApp(b.transmission);
    if (trans) query.transmission = new RegExp(`^${trans}$`, 'i');

    const cars = await activeCars(query);
    const start = parseAppDate(b.start_datetime);
    const end = parseAppDate(b.end_datetime);
    const haveDates = start && end && end > start;

    const booked = haveDates ? await bookedCarIds(cars.map((c) => c._id), start, end) : new Set();
    const favourites = await favouritesOf(user && user._id);
    const fares = new Map();
    if (haveDates) {
      for (const c of cars) fares.set(String(c._id), calculateFare(c, start, end, false, null, 0).bookingFare);
    }
    const ctx = { booked, favourites, fares };
    const list = cars
      .map((c) => mappers.carToApp(c, ctx))
      .sort((x, y) => (x.availability === 'booked') - (y.availability === 'booked'));
    return ok(res, 'ok', list);
  } catch (e) {
    console.error('[mobileApi] carslist error:', e.message);
    return fail(res, 'Could not load cars', []);
  }
};

// POST favoritelist
const favoritelist = async (req, res) => {
  try {
    const favs = await UserFavorite.find({ userId: req.mUser._id }).select('carId');
    const ids = favs.map((f) => f.carId);
    const cars = await activeCars({ _id: { $in: ids } });
    const ctx = { favourites: new Set(ids.map(String)) };
    return ok(res, 'ok', cars.map((c) => mappers.carToApp(c, ctx)));
  } catch (e) {
    console.error('[mobileApi] favoritelist error:', e.message);
    return fail(res, 'Could not load favourites', []);
  }
};

// POST favorite — add (1) / remove (0)
const favorite = async (req, res) => {
  try {
    const carId = str(req.body.car_id);
    if (!/^[0-9a-fA-F]{24}$/.test(carId)) return fail(res, 'Car not found', null);
    const on = Number(req.body.favorite) === 1;
    if (on) {
      const car = await Car.findOne({ _id: carId, isDeleted: { $ne: true } }).select('_id');
      if (!car) return fail(res, 'Car not found', null);
      await UserFavorite.updateOne({ userId: req.mUser._id, carId }, { $setOnInsert: { userId: req.mUser._id, carId } }, { upsert: true });
    } else {
      await UserFavorite.deleteOne({ userId: req.mUser._id, carId });
    }
    return ok(res, 'Updated', null);
  } catch (e) {
    console.error('[mobileApi] favorite error:', e.message);
    return fail(res, 'Could not update favourite', null);
  }
};

// POST checkcoupon — the app compares message with "This is valid coupon" exactly
const checkcoupon = async (req, res) => {
  try {
    const coupon = await validCouponFor(req.body.coupon);
    const problem = couponProblem(coupon, null);
    if (problem) return ok(res, problem, null);
    return ok(res, 'This is valid coupon', null);
  } catch (e) {
    console.error('[mobileApi] checkcoupon error:', e.message);
    return ok(res, 'Could not check coupon', null);
  }
};

// ── booking ───────────────────────────────────────────────────────────────────

// POST checkout — creates the booking (pending) and returns the amounts
const checkout = async (req, res) => {
  const user = req.mUser;
  const b = req.body;
  try {
    if (!isReal(user.mobile)) return fail(res, 'Please login with your mobile number to book', null);
    const carId = str(b.car_id);
    if (!/^[0-9a-fA-F]{24}$/.test(carId)) return fail(res, 'Car not found', null);
    const start = parseAppDate(b.start_datetime);
    const end = parseAppDate(b.end_datetime);
    if (!start || !end) return fail(res, 'Please select valid pickup and return date and time', null);
    if (end <= start) return fail(res, 'Return time must be after pickup time', null);
    if (start.getTime() < Date.now() - 5 * 60 * 1000) return fail(res, 'Pickup time must be in the future', null);
    if ((end - start) / 3600000 > 24 * 90) return fail(res, 'Booking duration is too long', null);

    const car = await Car.findOne({ _id: carId, isActive: true, isDeleted: { $ne: true } }).populate('cityId');
    if (!car || !car.cityId) return fail(res, 'Car not found', null);

    const conflict = await Booking.findOne({
      carId: car._id,
      status: { $in: ACTIVE_BOOKING_STATUSES },
      isDeleted: { $ne: true },
      startTime: { $lt: end },
      endTime: { $gt: start },
    });
    if (conflict) return fail(res, 'Car is not available for selected dates', null);

    const doorstep = str(b.home_delivery) === '1';
    const address = str(b.home_address);
    if (doorstep && address.length < 5) return fail(res, 'Please enter your delivery address', null);

    const couponCode = str(b.coupon).toUpperCase();
    let coupon = null;
    if (couponCode) {
      coupon = await validCouponFor(couponCode);
      const problem = couponProblem(coupon, car.cityId._id);
      if (problem) return fail(res, problem, null);
    }

    const fare = calculateFare(car, start, end, doorstep, coupon, car.cityId.deliveryCharge || 500);
    if (coupon && fare.bookingFare < (coupon.minBookingAmount || 0)) {
      return fail(res, `Minimum booking amount of Rs. ${coupon.minBookingAmount} required for this coupon`, null);
    }

    const pickup = doorstep ? address : mappers.cityPlace(car.cityId) || car.cityId.name;
    const booking = await Booking.create({
      bookingId: generateBookingId(),
      userId: user._id,
      carId: car._id,
      cityId: car.cityId._id,
      startTime: start,
      endTime: end,
      pickupLocation: pickup,
      doorstepDelivery: doorstep,
      deliveryAddress: doorstep ? address : undefined,
      doorstepCharge: fare.doorstepCharge,
      bookingFare: fare.bookingFare,
      securityDeposit: car.securityDeposit,
      gst: fare.gst,
      discount: fare.discountAmount,
      totalAmount: fare.totalAmount,
      tokenAmount: fare.tokenAmount,
      balanceDue: fare.totalAmount,
      couponCode: coupon ? coupon.code : undefined,
      status: 'pending',
    });

    const payable = payableOf(fare.totalAmount);
    const row = await MobileCheckout.create({
      mid: await nextMid(),
      bookingRef: booking._id,
      userId: user._id,
      bookingCode: booking.bookingId,
      netPayable: fare.totalAmount,
      payable,
      state: 'created',
    });

    const percent = coupon && fare.bookingFare > 0 ? Math.round((fare.discountAmount / fare.bookingFare) * 100) : 0;
    return ok(res, 'ok', {
      booking_id: row.mid,
      car_id: String(car._id),
      user_id: String(user._id),
      city_id: mappers.APP_CITY_ID,
      start_datetime: fmtIst(start),
      end_datetime: fmtIst(end),
      name: car.name,
      fuel: car.fuel || '',
      seats: String(car.seats || ''),
      car_type: car.type === 'Hatchback' ? 'Hatch Back' : car.type || '',
      transmission: car.transmission || '',
      duration: durationText(start, end),
      place: mappers.cityPlace(car.cityId),
      image: (car.images && car.images[0]) || '',
      vehicle_number: car.registrationNo || '',
      regular_price: String(rupees(car.regularPrice)),
      weekend_price: String(rupees(car.weekendPrice)),
      overall_fare: rupees(fare.bookingFare),
      refundable_deposit: String(rupees(car.securityDeposit)),
      coupon_applied: coupon ? coupon.code : '',
      coupon_discount_percent: String(percent),
      net_payable: rupees(fare.totalAmount),
    });
  } catch (e) {
    console.error('[mobileApi] checkout error:', e.message);
    return fail(res, 'Could not create booking. Please try again', null);
  }
};

// find a checkout row that belongs to this user
const ownCheckout = async (mid, userId) => {
  const n = Number(String(mid).trim());
  if (!Number.isInteger(n)) return null;
  const row = await MobileCheckout.findOne({ mid: n });
  if (!row || String(row.userId) !== String(userId)) return null;
  return row;
};

// POST booking — the app reports the Razorpay result. NEVER trusted on its own.
const booking = async (req, res) => {
  try {
    const row = await ownCheckout(req.body.booking_id, req.mUser._id);
    if (!row) return fail(res, 'Booking not found', null);

    if (Number(req.body.payment_status) !== 1) {
      if (row.state === 'created' || row.state === 'paid_reported') {
        await MobileCheckout.updateOne({ _id: row._id, state: { $in: ['created', 'paid_reported'] } }, { $set: { state: 'failed' } });
      }
      return fail(res, 'Payment failed. Please try again', null);
    }

    if (row.state === 'confirmed') return ok(res, 'Booking confirmed', null);

    const bk = await Booking.findById(row.bookingRef);
    if (!bk || bk.isDeleted) return fail(res, 'Booking not found', null);
    if (bk.status === 'cancelled') return fail(res, 'This booking was cancelled', null);
    if (bk.status === 'confirmed') return ok(res, 'Booking confirmed', null);

    await MobileCheckout.updateOne(
      { _id: row._id, state: { $in: ['created', 'failed', 'unverified'] } },
      { $set: { state: 'paid_reported', reportedPaidAt: new Date() } }
    );
    // Razorpay can lag a moment behind the app: try a few times, then let the reconciler finish.
    const fresh = await MobileCheckout.findById(row._id);
    for (let i = 0; i < 3; i += 1) {
      const result = await payments.verifyCheckout(fresh);
      if (result === 'confirmed') return ok(res, 'Booking confirmed', null);
      if (result === 'error') break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    return ok(res, 'Payment received. Your booking will be confirmed shortly', null);
  } catch (e) {
    console.error('[mobileApi] booking error:', e.message);
    return fail(res, 'Could not confirm booking. If money was deducted it will be confirmed shortly', null);
  }
};

// POST mybookings
const mybookings = async (req, res) => {
  try {
    const user = req.mUser;
    const rows = await Booking.find({
      userId: user._id,
      isDeleted: { $ne: true },
    }).populate({ path: 'carId', populate: { path: 'cityId', select: 'name pickupLocations' } }).sort({ createdAt: -1 }).limit(100);

    const list = [];
    for (const bk of rows) {
      const car = bk.carId;
      if (!car) continue;
      // Abandoned, never-paid checkouts are not history.
      if (bk.status === 'pending') {
        const row = await MobileCheckout.findOne({ bookingRef: bk._id });
        if (!row || row.state !== 'paid_reported') continue;
      }
      const row = await ensureMid(bk);
      const paid = rupees(bk.amountPaid);
      list.push({
        booking_id: String(row.mid),
        car_id: String(car._id),
        car_name: car.name || '',
        fuel: car.fuel || '',
        seats: String(car.seats || ''),
        car_type: car.type === 'Hatchback' ? 'Hatch Back' : car.type || '',
        transmission: car.transmission || '',
        car_image: (car.images && car.images[0]) || '',
        place: mappers.cityPlace(car.cityId),
        booking_from: fmtIst(bk.startTime),
        booking_to: fmtIst(bk.endTime),
        final_car_price: String(rupees(bk.bookingFare)),
        refund: String(rupees(bk.securityDeposit)),
        net_paid: String(paid),
        home_delivery: bk.doorstepDelivery ? '1' : '0',
        home_delivery_charges: String(rupees(bk.doorstepCharge)),
        payment_status: paid > 0 || bk.status === 'confirmed' ? '1' : '0',
      });
    }
    return ok(res, 'ok', list);
  } catch (e) {
    console.error('[mobileApi] mybookings error:', e.message);
    return fail(res, 'Could not load bookings', []);
  }
};

// POST cancelbooking — same policy as the website
const cancelbooking = async (req, res) => {
  try {
    const row = await ownCheckout(req.body.booking_id, req.mUser._id);
    if (!row) return fail(res, 'Booking not found', null);
    const bk = await Booking.findById(row.bookingRef).populate('carId');
    if (!bk || bk.isDeleted) return fail(res, 'Booking not found', null);
    if (['completed', 'cancelled'].includes(bk.status)) return fail(res, 'Booking cannot be cancelled', null);
    if (bk.status === 'active') return fail(res, 'This booking is already in progress. Please contact support to cancel', null);

    // >24h before pickup: full refund of what was paid; 12–24h: 50%; under 12h: none
    const hoursUntilStart = (bk.startTime - new Date()) / 3600000;
    let refundAmount = 0;
    if (hoursUntilStart > 24) refundAmount = bk.amountPaid;
    else if (hoursUntilStart > 12) refundAmount = Math.round(bk.amountPaid * 0.5);

    bk.status = 'cancelled';
    bk.cancellationReason = 'Cancelled from mobile app';
    bk.cancelledAt = new Date();
    bk.refundAmount = refundAmount;
    await bk.save();

    try {
      const user = req.mUser;
      const { sendCancellationEmail } = require('../services/email');
      const { sendBookingCancelledToUser } = require('../services/whatsapp');
      if (user.email) await sendCancellationEmail(user, bk);
      if (isReal(user.mobile)) await sendBookingCancelledToUser(user, bk, bk.carId);
    } catch (e) {
      console.error('[mobileApi] cancel notifications failed (non-fatal):', e.message);
    }
    return ok(res, 'Booking cancelled', null);
  } catch (e) {
    console.error('[mobileApi] cancelbooking error:', e.message);
    return fail(res, 'Could not cancel booking', null);
  }
};

// ── analytics / contacts: accepted, nothing stored ───────────────────────────

const navigationevent = async (req, res) => ok(res, 'ok', null);

// The app uploads the user's whole phone book here. We do NOT keep it:
// storing a customer's contacts needs their explicit consent and a legal basis
// (and Play Store policy), so this only acknowledges the call.
const contactsync = async (req, res) => ok(res, 'ok', null);

module.exports = {
  login, verifyotp, updateprofile, uploaddoc, dashboard, carslist, favoritelist, favorite,
  checkcoupon, checkout, booking, mybookings, cancelbooking, navigationevent, contactsync,
  LOGIN_AGAIN,
};
