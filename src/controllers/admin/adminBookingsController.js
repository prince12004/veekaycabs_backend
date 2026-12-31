const Booking = require('../../models/Booking');
const Car = require('../../models/Car');
const BookingMedia = require('../../models/BookingMedia');
const TeamMember = require('../../models/TeamMember');
const UserDocument = require('../../models/UserDocument');
const { ensureAgreement, missingDocuments } = require('../../services/agreementService');
const User = require('../../models/User');
const { v4: uuidv4 } = require('uuid');
const { sendBookingConfirmedV2ToUser, notifyAdminNewBooking, sendBookingCancelledToUser, sendBookingInvoiceToUser, sendClosingBillToUser } = require('../../services/whatsapp');
const { getFileUrl } = require('../../middleware/upload');
const { buildBookedByCondition, buildMemberIndex, cleanDisplayName, normalizeName } = require('../../utils/bookedBy');
const { startOfDay, endOfDay } = require('../../utils/dateRange');
const lossService = require('../../services/lossService');

// Cloudinary stores videos under /video/upload/ (no extension); local
// fallback files keep their extension.
const isVideoUrl = (url = '') => /\.(mp4|mov|avi|webm|mkv|3gp)(\?|$)/i.test(url) || url.includes('/video/upload/');

const generateBookingId = () => {
  const ts = Date.now().toString().slice(-6);
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `VK${ts}${rand}`;
};

const getSchedule = async (req, res) => {
  try {
    const { date, city, status } = req.query;
    const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : new Date().toISOString().slice(0, 10);
    const dayStart = new Date(`${dateStr}T00:00:00`);
    const dayEnd = new Date(`${dateStr}T23:59:59.999`);

    const baseFilter = { isDeleted: { $ne: true } };
    if (city) baseFilter.cityId = city;
    baseFilter.status = status || { $ne: 'cancelled' };

    const populate = (q) => q
      .populate('userId', 'name mobile')
      .populate('carId', 'name registrationNo type')
      .populate('cityId', 'name');

    const [departures, arrivals, teamMembers] = await Promise.all([
      populate(Booking.find({ ...baseFilter, startTime: { $gte: dayStart, $lte: dayEnd } })).sort({ startTime: 1 }),
      populate(Booking.find({ ...baseFilter, endTime: { $gte: dayStart, $lte: dayEnd } })).sort({ endTime: 1 }),
      TeamMember.find(),
    ]);

    // One person is stored under many spellings; show the team member's name.
    const members = buildMemberIndex(teamMembers);
    const withBookedBy = (b) => {
      const raw = cleanDisplayName(b.bookedBy);
      return { ...b.toJSON(), bookedByName: raw ? (members.get(normalizeName(b.bookedBy))?.name || raw) : '' };
    };

    return res.json({
      success: true,
      date: dateStr,
      data: { departures: departures.map(withBookedBy), arrivals: arrivals.map(withBookedBy) },
    });
  } catch (error) {
    console.error('admin getSchedule error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch schedule' });
  }
};

// GET /api/admin/bookings/closing-bills?from=&to=&page=&limit=&search=&settlementType=due|refund
// Finance-style listing of every booking that's been through "Close Booking"
// (has a closingBill), filterable by the date it was CLOSED (not created/
// picked up) — separate from the day-to-day operational bookings list.
// settlementType narrows the LIST to just bookings with money due / refund
// pending, server-side (across all matching bookings, not just this page) —
// while the Due/Refund totals below always reflect the full date/search
// scope regardless of which tile (if any) is currently selected, so the
// two summary numbers don't shift depending on what's filtered.
const getClosingBills = async (req, res) => {
  try {
    const { from, to, page = 1, limit = 20, search, settlementType } = req.query;
    const conditions = [{ isDeleted: { $ne: true } }, { 'closingBill.closedAt': { $exists: true } }];
    if (from) conditions.push({ 'closingBill.closedAt': { $gte: new Date(`${from}T00:00:00+05:30`) } });
    if (to) conditions.push({ 'closingBill.closedAt': { $lte: new Date(`${to}T23:59:59.999+05:30`) } });
    if (search) {
      const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const [matchingCars, matchingUsers] = await Promise.all([
        Car.find({ $or: [{ registrationNo: regex }, { name: regex }] }, '_id'),
        User.find({ $or: [{ name: regex }, { mobile: regex }] }, '_id'),
      ]);
      conditions.push({
        $or: [
          { bookingId: regex },
          { carId: { $in: matchingCars.map((c) => c._id) } },
          { userId: { $in: matchingUsers.map((u) => u._id) } },
        ],
      });
    }
    const baseFilter = { $and: conditions };

    const listConditions = [...conditions];
    if (settlementType === 'due') {
      listConditions.push({ 'closingBill.settlementAmount': { $gt: 0 } });
    } else if (settlementType === 'refund') {
      listConditions.push({ 'closingBill.settlementAmount': { $lt: 0 }, 'closingBill.refundPaid': { $ne: true } });
    }
    const filter = { $and: listConditions };

    const [total, grandTotal, bookings, totalsAgg] = await Promise.all([
      Booking.countDocuments(filter),
      // Unaffected by settlementType — the "Closed Bookings" tile always shows
      // every closed booking in the date/search scope, not just the filtered subset.
      Booking.countDocuments(baseFilter),
      Booking.find(filter)
        .populate('userId', 'name mobile email')
        .populate('carId', 'name registrationNo type')
        .populate('cityId', 'name')
        .sort({ 'closingBill.closedAt': -1 })
        .skip((parseInt(page) - 1) * parseInt(limit))
        .limit(parseInt(limit)),
      Booking.aggregate([
        { $match: baseFilter },
        {
          $group: {
            _id: null,
            totalDue: {
              $sum: { $cond: [{ $gt: ['$closingBill.settlementAmount', 0] }, '$closingBill.settlementAmount', 0] },
            },
            totalRefund: {
              $sum: {
                $cond: [
                  { $and: [{ $lt: ['$closingBill.settlementAmount', 0] }, { $ne: ['$closingBill.refundPaid', true] }] },
                  { $abs: '$closingBill.settlementAmount' },
                  0,
                ],
              },
            },
          },
        },
      ]),
    ]);

    return res.json({
      success: true,
      data: bookings,
      total,
      grandTotal,
      page: parseInt(page),
      pages: Math.ceil(total / parseInt(limit)) || 1,
      totalDue: totalsAgg[0]?.totalDue || 0,
      totalRefund: totalsAgg[0]?.totalRefund || 0,
    });
  } catch (error) {
    console.error('admin getClosingBills error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch closing bills' });
  }
};

const countBookingsByStatus = async (filter) => {
  const [pending, confirmed, active, completed, cancelled, dropOffs, closed, billPending] = await Promise.all([
    ...['pending', 'confirmed', 'active', 'completed', 'cancelled'].map((status) => Booking.countDocuments({ ...filter, status })),
    Booking.countDocuments({ ...filter, status: 'pending', amountPaid: 0 }),
    Booking.countDocuments({ ...filter, status: 'completed', 'closingBill.closedAt': { $ne: null } }),
    Booking.countDocuments({ ...filter, status: 'completed', 'closingBill.closedAt': null }),
  ]);
  return { pending, confirmed, active, completed, cancelled, dropOffs, closed, billPending };
};

// The filters shared by the bookings list and the CSV export, so an export
// holds exactly the rows the admin was looking at.
const buildBookingFilter = async ({ status, city, from, to, search, isOffline, bookedBy }) => {
  const filter = { isDeleted: { $ne: true } };

  if (status) filter.status = status;
  if (city) filter.cityId = city;
  if (isOffline === 'true') filter.isOffline = true;
  if (isOffline === 'false') filter.isOffline = { $ne: true };
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = startOfDay(from);
    if (to) filter.createdAt.$lte = endOfDay(to);
  }
  if (bookedBy) filter.bookedBy = await buildBookedByCondition(bookedBy);
  if (search) {
    // bookingId lives on Booking itself, but car reg. no. / name and
    // customer name / mobile live on referenced collections — resolve
    // those to ids first so they can join the same $or.
    const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const [matchingCars, matchingUsers] = await Promise.all([
      Car.find({ $or: [{ registrationNo: regex }, { name: regex }] }, '_id'),
      User.find({ $or: [{ name: regex }, { mobile: regex }] }, '_id'),
    ]);
    filter.$or = [
      { bookingId: regex },
      { carId: { $in: matchingCars.map((c) => c._id) } },
      { userId: { $in: matchingUsers.map((u) => u._id) } },
    ];
  }
  return filter;
};

// Drop-offs are pending bookings nothing has been paid on.
const applyDropOffs = (filter) => {
  filter.status = 'pending';
  filter.amountPaid = 0;
};

// "Closed" is not a status: it is a completed booking whose closing bill has
// been generated. "Bill pending" is a completed booking that has no bill yet.
const applyBillStatus = (filter, billStatus) => {
  if (billStatus !== 'closed' && billStatus !== 'pending') return;
  filter.status = 'completed';
  filter['closingBill.closedAt'] = billStatus === 'closed' ? { $ne: null } : null;
};

// GET /api/admin/bookings
const getAllBookings = async (req, res) => {
  try {
    const { page = 1, limit = 20, dropOffs, withCounts } = req.query;
    const filter = await buildBookingFilter(req.query);

    // The summary cards cover every booking matching the other filters, not
    // just this page, and ignore the status picked so they don't zero each other.
    const { status: _status, ...countFilter } = filter;
    if (dropOffs === 'true') applyDropOffs(filter);
    applyBillStatus(filter, req.query.billStatus);

    const [total, bookings, counts] = await Promise.all([
      Booking.countDocuments(filter),
      Booking.find(filter)
        .populate('userId', 'name mobile email')
        .populate('carId', 'name registrationNo type')
        .populate('cityId', 'name')
        .sort({ createdAt: -1 })
        .skip((parseInt(page) - 1) * parseInt(limit))
        .limit(parseInt(limit)),
      withCounts === 'true' ? countBookingsByStatus(countFilter) : undefined,
    ]);

    return res.json({
      success: true,
      data: bookings,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / parseInt(limit)),
      ...(counts ? { counts } : {}),
    });
  } catch (error) {
    console.error('admin getAllBookings error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch bookings' });
  }
};

// GET /api/admin/bookings/:id
const getBookingDetail = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id)
      .populate('userId', 'name mobile email address kycStatus profilePic')
      .populate('carId')
      .populate('cityId');

    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    return res.json({ success: true, data: booking });
  } catch (error) {
    console.error('admin getBookingDetail error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch booking' });
  }
};

// DELETE /api/admin/bookings/:id — soft delete: hides it from every list
// (admin + customer "My Bookings") and frees its dates for new bookings,
// but the row and its financial history are never actually removed.
const deleteBooking = async (req, res) => {
  try {
    const booking = await Booking.findByIdAndUpdate(req.params.id, { isDeleted: true }, { new: true });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    return res.json({ success: true, message: 'Booking deleted successfully' });
  } catch (error) {
    console.error('admin deleteBooking error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete booking' });
  }
};

// POST /api/admin/bookings/offline
const createOfflineBooking = async (req, res) => {
  try {
    const {
      userId, carId, startTime, endTime, pickupLocation,
      paymentMode = 'offline_cash', deliveryAddress,
      bookedBy,
      amountPaid = 0, notes,
      bookingFare: bookingFareOverride, securityDeposit: securityDepositOverride,
      doorstepCharge: doorstepChargeOverride, gstPercent = 0,
    } = req.body;
    // Sent as a stringified value over multipart/form-data (needed for the
    // payment-screenshot file upload) — the string "false" is truthy in JS,
    // so it must be parsed explicitly instead of trusted as a boolean.
    const doorstepDelivery = req.body.doorstepDelivery === true || req.body.doorstepDelivery === 'true';

    if (!carId || !startTime || !endTime || !pickupLocation) {
      return res.status(400).json({
        success: false,
        message: 'carId, startTime, endTime, pickupLocation are required',
      });
    }

    const car = await Car.findById(carId).populate('cityId');
    if (!car || !car.isActive) {
      return res.status(404).json({ success: false, message: 'Car not found' });
    }

    const start = new Date(startTime);
    const end = new Date(endTime);

    const conflict = await Booking.findOne({
      carId,
      status: { $in: ['confirmed', 'active'] },
      isDeleted: { $ne: true },
      $or: [{ startTime: { $lt: end }, endTime: { $gt: start } }],
    });
    if (conflict) {
      return res.status(409).json({ success: false, message: 'Car not available for selected dates' });
    }

    // Rent and security default to the car's stored pricing, but the admin can
    // override either one on the offline-booking form (e.g. a negotiated walk-in
    // rate, or security actually collected differing from the car's default) —
    // whatever is entered there is what gets billed and shown on the invoice.
    const hasOverride = (v) => v !== undefined && v !== null && v !== '';
    if (hasOverride(bookingFareOverride) && (isNaN(Number(bookingFareOverride)) || Number(bookingFareOverride) < 0)) {
      return res.status(400).json({ success: false, message: 'Invalid rent amount' });
    }
    if (hasOverride(securityDepositOverride) && (isNaN(Number(securityDepositOverride)) || Number(securityDepositOverride) < 0)) {
      return res.status(400).json({ success: false, message: 'Invalid security deposit amount' });
    }
    if (hasOverride(doorstepChargeOverride) && (isNaN(Number(doorstepChargeOverride)) || Number(doorstepChargeOverride) < 0)) {
      return res.status(400).json({ success: false, message: 'Invalid pickup & drop charge' });
    }
    if (isNaN(Number(gstPercent)) || Number(gstPercent) < 0 || Number(gstPercent) > 100) {
      return res.status(400).json({ success: false, message: 'Invalid GST percentage' });
    }
    if (doorstepDelivery && !String(deliveryAddress || '').trim()) {
      return res.status(400).json({ success: false, message: 'Delivery address is required for pickup & drop' });
    }
    // Any amount collected at booking time needs proof — same rule as adding
    // a payment later via addBookingPayment, applied here too so an initial
    // advance can't be recorded without a screenshot either.
    if (Number(amountPaid) > 0 && !req.file) {
      return res.status(400).json({ success: false, message: 'Payment screenshot is required when an amount has been received' });
    }

    const hours = Math.ceil((end - start) / (1000 * 60 * 60));
    const isWeekend = [0, 6].includes(start.getDay());
    const rate = isWeekend ? car.weekendPrice : car.regularPrice;
    const bookingFare = hasOverride(bookingFareOverride) ? Number(bookingFareOverride) : hours * rate;
    const securityDeposit = hasOverride(securityDepositOverride) ? Number(securityDepositOverride) : car.securityDeposit;
    // GST is off (0%) by default for offline bookings — the admin-entered
    // Rent is normally the final walk-in price already agreed with the
    // customer, not a pre-tax base, so auto-adding a fixed rate would
    // silently inflate the total beyond what was actually collected.
    // Admin can still opt in per-booking by setting a GST % explicitly
    // (e.g. for a corporate customer who needs a GST-inclusive invoice).
    const gst = Math.round(bookingFare * (Number(gstPercent) / 100));
    const defaultDoorstepCharge = car.doorstepDeliveryCharge ?? car.cityId?.deliveryCharge ?? 500;
    const doorstepCharge = doorstepDelivery
      ? (hasOverride(doorstepChargeOverride) ? Number(doorstepChargeOverride) : defaultDoorstepCharge)
      : 0;
    const totalAmount = bookingFare + gst + doorstepCharge + securityDeposit;
    const tokenAmount = Math.min(1000, Math.round(totalAmount * 0.2));
    const balanceDue = totalAmount - amountPaid;

    // A car is only handed over against a signed agreement, which needs the
    // customer's identity documents — so they are collected here, with the booking.
    {
      const existingUser = userId ? { _id: userId } : (req.body.mobile ? await User.findOne({ mobile: req.body.mobile }).select('_id') : null);
      const customerDocs = existingUser ? await UserDocument.findOne({ userId: existingUser._id }) : null;
      const missingDocs = missingDocuments(customerDocs);
      if (missingDocs.length) {
        return res.status(400).json({ success: false, code: 'KYC_REQUIRED', message: `Add the customer's documents first: ${missingDocs.join(', ')}` });
      }
    }

    // Use or create user
    let resolvedUserId = userId;
    if (!resolvedUserId) {
      const { mobile, name } = req.body;
      if (!mobile) {
        return res.status(400).json({ success: false, message: 'userId or mobile required for offline booking' });
      }
      let user = await User.findOne({ mobile });
      if (!user) {
        user = await User.create({ mobile, name: name || `Walk-in ${mobile.slice(-4)}`, isVerified: true });
      }
      resolvedUserId = user._id;
    }

    const bookingId = generateBookingId();
    const initialPayment = Number(amountPaid) > 0
      ? [{
          amount: Number(amountPaid),
          date: new Date(),
          mode: paymentMode === 'offline_qr' ? 'upi' : paymentMode === 'offline_cash' ? 'cash' : 'upi',
          screenshotUrl: getFileUrl(req.file),
          note: 'Collected at booking creation',
        }]
      : [];
    const booking = await Booking.create({
      bookingId,
      userId: resolvedUserId,
      carId: car._id,
      cityId: car.cityId._id,
      startTime: start,
      endTime: end,
      pickupLocation,
      bookedBy: bookedBy ? String(bookedBy) : undefined,
      doorstepDelivery,
      deliveryAddress: doorstepDelivery ? deliveryAddress : undefined,
      doorstepCharge,
      bookingFare,
      securityDeposit,
      gst,
      totalAmount,
      tokenAmount,
      balanceDue,
      amountPaid,
      payments: initialPayment,
      paymentMode,
      status: 'confirmed',
      isOffline: true,
      challanDetails: notes,
    });

    await User.findByIdAndUpdate(resolvedUserId, { $inc: { totalBookings: 1 } });
    // Draft the rental agreement now so it is ready to sign at handover.
    ensureAgreement(booking._id).catch((e) => console.error('ensureAgreement failed for', booking.bookingId, e.message));

    const populated = await Booking.findById(booking._id)
      .populate('userId', 'name mobile')
      .populate('carId', 'name registrationNo')
      .populate('cityId', 'name');

    // Send WhatsApp confirmation for offline bookings too
    const offlineMobile = populated.userId?.mobile;
    if (offlineMobile && !String(offlineMobile).startsWith('google_')) {
      sendBookingConfirmedV2ToUser(populated.userId, populated, populated.carId).catch(() => { });
    }

    return res.status(201).json({ success: true, data: populated });
  } catch (error) {
    console.error('admin createOfflineBooking error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create offline booking' });
  }
};

// GET /api/admin/bookings/export — takes the same filters as the list
// (search, status or dropOffs, from/to, bookedBy, city, isOffline).
const exportBookings = async (req, res) => {
  try {
    const filter = await buildBookingFilter(req.query);
    if (req.query.dropOffs === 'true') applyDropOffs(filter);
    applyBillStatus(filter, req.query.billStatus);

    const [bookings, teamMembers] = await Promise.all([
      Booking.find(filter)
        .populate('userId', 'name mobile email')
        .populate('carId', 'name registrationNo')
        .populate('cityId', 'name')
        .sort({ createdAt: -1 })
        .limit(10000),
      TeamMember.find(),
    ]);
    // One person is stored under many spellings; show the team member's name.
    const members = buildMemberIndex(teamMembers);
    const bookedByName = (value) => {
      const raw = cleanDisplayName(value);
      return raw ? (members.get(normalizeName(value))?.name || raw) : '';
    };

    const headers = [
      'Booking ID', 'User Name', 'Mobile', 'Email',
      'Car', 'Reg No', 'City', 'Start Time', 'End Time',
      'Status', 'Booked By', 'Booking Fare', 'GST', 'Total Amount', 'Amount Paid', 'Payment Mode', 'Created At',
    ];

    const rows = bookings.map((b) => [
      b.bookingId,
      b.userId?.name || '',
      b.userId?.mobile || '',
      b.userId?.email || '',
      b.carId?.name || '',
      b.carId?.registrationNo || '',
      b.cityId?.name || '',
      b.startTime ? new Date(b.startTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '',
      b.endTime ? new Date(b.endTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '',
      b.status,
      bookedByName(b.bookedBy),
      b.bookingFare,
      b.gst,
      b.totalAmount,
      b.amountPaid,
      b.paymentMode,
      new Date(b.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    ]);

    const csv = [headers, ...rows]
      .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="bookings-${Date.now()}.csv"`);
    return res.send(csv);
  } catch (error) {
    console.error('admin exportBookings error:', error);
    return res.status(500).json({ success: false, message: 'Failed to export bookings' });
  }
};

// PATCH /api/admin/bookings/:id/status
const updateBookingStatus = async (req, res) => {
  try {
    const { status, amountPaid, notes } = req.body;
    const allowed = ['pending', 'confirmed', 'active', 'completed', 'cancelled'];
    if (status && !allowed.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const existing = await Booking.findById(req.params.id, 'totalAmount amountPaid');
    if (!existing) return res.status(404).json({ success: false, message: 'Booking not found' });

    const update = {};
    if (status) update.status = status;
    if (amountPaid !== undefined) update.amountPaid = amountPaid;
    if (notes !== undefined) update.challanDetails = notes;
    update.balanceDue = existing.totalAmount - (amountPaid !== undefined ? amountPaid : existing.amountPaid);

    const booking = await Booking.findByIdAndUpdate(req.params.id, { $set: update }, { new: true })
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type')
      .populate('cityId', 'name');

    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    // Send WhatsApp when admin confirms or cancels a booking
    const userMobile = booking.userId?.mobile;
    const hasRealMobile = userMobile && !String(userMobile).startsWith('google_');
    if (hasRealMobile) {
      if (status === 'confirmed' || status === 'active') {
        const car = booking.carId;
        sendBookingConfirmedV2ToUser(booking.userId, booking, car).catch(() => { });
        notifyAdminNewBooking(booking).catch(() => { });
      } else if (status === 'cancelled') {
        sendBookingCancelledToUser(booking.userId, booking, booking.carId).catch(() => { });
      }
    }

    return res.json({ success: true, data: booking });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to update booking' });
  }
};

// PUT /api/admin/bookings/:id — update dates, amount, notes
const updateBooking = async (req, res) => {
  try {
    const { startTime, endTime, totalAmount, bookingFare, gst, amountPaid, notes, paymentMode, doorstepDelivery, deliveryAddress, doorstepCharge, carId, bookedBy } = req.body;
    const update = {};
    if (startTime) update.startTime = new Date(startTime);
    if (endTime) update.endTime = new Date(endTime);
    if (carId) {
      if (!carId) return res.status(400).json({ success: false, message: 'Invalid car selection' });
      const existingBooking = await Booking.findById(req.params.id, 'startTime endTime carId');
      if (!existingBooking) return res.status(404).json({ success: false, message: 'Booking not found' });
      if (String(existingBooking.carId) !== String(carId)) {
        const newCar = await Car.findById(carId);
        if (!newCar || !newCar.isActive) return res.status(404).json({ success: false, message: 'Selected car not available' });
        const conflictStart = startTime ? new Date(startTime) : existingBooking.startTime;
        const conflictEnd = endTime ? new Date(endTime) : existingBooking.endTime;
        if (isNaN(conflictStart.getTime()) || isNaN(conflictEnd.getTime())) {
          return res.status(400).json({ success: false, message: 'Invalid booking dates' });
        }
        const conflict = await Booking.findOne({
          carId,
          _id: { $ne: existingBooking._id },
          status: { $in: ['confirmed', 'active'] },
          isDeleted: { $ne: true },
          $or: [
            { startTime: { $lt: conflictEnd }, endTime: { $gt: conflictStart } },
          ],
        });
        if (conflict) {
          return res.status(409).json({ success: false, message: 'Selected car is already booked for this period' });
        }
        update.carId = newCar._id;
        update.cityId = newCar.cityId;
      }
    }
    if (bookedBy !== undefined) update.bookedBy = bookedBy;
    // bookingFare ("Day Rental") is a separate field from totalAmount — it's
    // what the closing bill's Final Settlement math reads. Editing dates
    // alone never touched it before, so shortening/lengthening a booking
    // left the old rent frozen in the closing bill even after totalAmount
    // was corrected. Admin sets it explicitly, same as the rest of this form.
    if (bookingFare !== undefined) {
      if (isNaN(Number(bookingFare)) || Number(bookingFare) < 0) {
        return res.status(400).json({ success: false, message: 'Invalid day rental amount' });
      }
      update.bookingFare = Number(bookingFare);
    }
    // GST as a direct amount here (not a %) — the admin already sees the
    // rent and can just type the rupee figure they want on the invoice.
    // Stays 0/untouched unless explicitly set, same opt-in behaviour as
    // offline booking creation.
    if (gst !== undefined) {
      if (isNaN(Number(gst)) || Number(gst) < 0) {
        return res.status(400).json({ success: false, message: 'Invalid GST amount' });
      }
      update.gst = Number(gst);
    }

    if (doorstepDelivery !== undefined) {
      update.doorstepDelivery = !!doorstepDelivery;
      if (doorstepDelivery) {
        if (!String(deliveryAddress || '').trim()) {
          return res.status(400).json({ success: false, message: 'Delivery address is required for pickup & drop' });
        }
        if (deliveryAddress !== undefined) update.deliveryAddress = deliveryAddress;
        if (doorstepCharge !== undefined) {
          if (isNaN(Number(doorstepCharge)) || Number(doorstepCharge) < 0) {
            return res.status(400).json({ success: false, message: 'Invalid pickup & drop charge' });
          }
          update.doorstepCharge = Number(doorstepCharge);
        }
      } else {
        // Turned off — clear the associated address/charge so a stale
        // doorstep charge can't linger on the invoice.
        update.deliveryAddress = '';
        update.doorstepCharge = 0;
      }
    }

    if (totalAmount !== undefined || amountPaid !== undefined) {
      const existing = await Booking.findById(req.params.id, 'totalAmount amountPaid closingBill');
      if (!existing) return res.status(404).json({ success: false, message: 'Booking not found' });

      const finalTotal = totalAmount !== undefined ? totalAmount : existing.totalAmount;
      const finalPaid = amountPaid !== undefined ? amountPaid : existing.amountPaid;
      if (totalAmount !== undefined) update.totalAmount = totalAmount;
      if (amountPaid !== undefined) update.amountPaid = amountPaid;
      update.balanceDue = finalTotal - finalPaid;

      // If this booking was already closed, keep its final settlement bill
      // in sync with a corrected payment figure — otherwise the stored
      // closing bill (and any future WhatsApp send/reprint of it) would
      // keep showing the old, now-stale refund/balance-due amount.
      // Skipped when bookingFare is *also* changing in this same request —
      // existing.closingBill.totalCharges is still the pre-edit figure at
      // this point, so patching settlementAmount from it here would blend a
      // corrected payment against a stale rent. Use "Recalculate Closing
      // Bill" after this save instead, which recomputes totalCharges fresh.
      if (existing.closingBill?.closedAt && amountPaid !== undefined && bookingFare === undefined) {
        update['closingBill.advancePaid'] = amountPaid;
        update['closingBill.settlementAmount'] = (existing.closingBill.totalCharges || 0) - amountPaid;
      }
    }

    if (notes !== undefined) update.challanDetails = notes;
    if (paymentMode !== undefined) update.paymentMode = paymentMode;

    const booking = await Booking.findByIdAndUpdate(req.params.id, { $set: update }, { new: true })
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type')
      .populate('cityId', 'name');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    // A payment recorded on a closed booking changes how much of its loss
    // charges are recovered — re-sync its Loss Register records.
    if (booking.closingBill?.closedAt && amountPaid !== undefined) {
      await lossService.syncFromClosingBill(booking._id, req.admin);
    }
    return res.json({ success: true, data: booking });
  } catch (error) {
    console.error('admin updateBooking error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update booking' });
  }
};

// PATCH /api/admin/bookings/:id/extend — push the return time out (mirrors
// the customer-facing extend in bookingsController.js, but settles
// immediately instead of going through Razorpay: the admin sees/edits the
// computed extra charge and records whatever extra payment was collected,
// same "admin's entered number is final" convention as the rest of the
// offline-booking flow — no GST is layered on top here either.
const extendBooking = async (req, res) => {
  try {
    const { newEndTime, extraAmount: extraAmountOverride, additionalPaymentReceived = 0 } = req.body;
    if (!newEndTime) {
      return res.status(400).json({ success: false, message: 'newEndTime is required' });
    }

    const booking = await Booking.findById(req.params.id).populate('carId', 'regularPrice weekendPrice');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!['confirmed', 'active'].includes(booking.status)) {
      return res.status(400).json({ success: false, message: 'Only confirmed or active bookings can be extended' });
    }

    const newEnd = new Date(newEndTime);
    if (isNaN(newEnd) || newEnd <= booking.endTime) {
      return res.status(400).json({ success: false, message: 'New end time must be after the current end time' });
    }

    const conflict = await Booking.findOne({
      carId: booking.carId._id,
      _id: { $ne: booking._id },
      status: { $in: ['confirmed', 'active'] },
      isDeleted: { $ne: true },
      $or: [{ startTime: { $lt: newEnd }, endTime: { $gt: booking.endTime } }],
    });
    if (conflict) {
      return res.status(409).json({ success: false, message: 'Car is already booked for someone else during the extended period' });
    }

    const extraHours = Math.ceil((newEnd - booking.endTime) / (1000 * 60 * 60));
    const car = booking.carId;
    const isWeekend = [0, 6].includes(booking.endTime.getDay());
    const rate = isWeekend ? car.weekendPrice : car.regularPrice;
    const defaultExtraAmount = extraHours * rate;
    const hasOverride = extraAmountOverride !== undefined && extraAmountOverride !== null && extraAmountOverride !== '';
    if (hasOverride && (isNaN(Number(extraAmountOverride)) || Number(extraAmountOverride) < 0)) {
      return res.status(400).json({ success: false, message: 'Invalid extra amount' });
    }
    if (isNaN(Number(additionalPaymentReceived)) || Number(additionalPaymentReceived) < 0) {
      return res.status(400).json({ success: false, message: 'Invalid additional payment amount' });
    }
    const extraAmount = hasOverride ? Number(extraAmountOverride) : defaultExtraAmount;
    const extraPaid = Number(additionalPaymentReceived) || 0;

    // Apply GST on the extra rent at whatever rate this booking was already
    // charged (gst / bookingFare) — previously an extension added no GST at
    // all, even when the original booking was GST-inclusive.
    const effectiveGstRate = booking.bookingFare > 0 ? (booking.gst || 0) / booking.bookingFare : 0;
    const extraGst = Math.round(extraAmount * effectiveGstRate);

    booking.endTime = newEnd;
    booking.bookingFare = (booking.bookingFare || 0) + extraAmount;
    booking.gst = (booking.gst || 0) + extraGst;
    booking.totalAmount = (booking.totalAmount || 0) + extraAmount + extraGst;
    booking.amountPaid = (booking.amountPaid || 0) + extraPaid;
    booking.balanceDue = booking.totalAmount - booking.amountPaid;
    await booking.save();

    const populated = await Booking.findById(booking._id)
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type')
      .populate('cityId', 'name');

    const extraTotal = extraAmount + extraGst;
    return res.json({
      success: true,
      data: populated,
      message: extraGst > 0
        ? `Booking extended by ${extraHours}h — Rs. ${extraAmount.toLocaleString('en-IN')} + Rs. ${extraGst.toLocaleString('en-IN')} GST = Rs. ${extraTotal.toLocaleString('en-IN')} added`
        : `Booking extended by ${extraHours}h — Rs. ${extraAmount.toLocaleString('en-IN')} added`,
    });
  } catch (error) {
    console.error('admin extendBooking error:', error);
    return res.status(500).json({ success: false, message: 'Failed to extend booking' });
  }
};

// PATCH /api/admin/bookings/:id/verification — save pickup/return condition checklist
const updateVehicleVerification = async (req, res) => {
  try {
    const { stage, condition } = req.body;
    if (!['pickup', 'return'].includes(stage)) {
      return res.status(400).json({ success: false, message: 'Invalid stage' });
    }
    if (!condition || typeof condition !== 'object') {
      return res.status(400).json({ success: false, message: 'Condition data required' });
    }

    const { fuel, odometer, challan, damage, extras, tyres, ac, documents } = condition;
    const field = stage === 'pickup' ? 'pickupCondition' : 'returnCondition';

    // Fuel level, odometer, pending/new challan and handover photos are
    // compulsory at BOTH pickup and return (a video is optional) — nothing is saved until all four
    // are present, so a car can never be marked handed over / returned
    // without the evidence.
    const missing = [];
    const fuelNum = fuel === '' || fuel == null ? NaN : Number(fuel);
    if (!Number.isFinite(fuelNum) || fuelNum < 0 || fuelNum > 100) missing.push('Fuel Level');
    const odoNum = odometer === '' || odometer == null ? NaN : Number(odometer);
    if (!Number.isFinite(odoNum) || odoNum < 0) missing.push('Odometer (km)');
    if (typeof challan !== 'boolean') missing.push(stage === 'pickup' ? 'Pending Challan' : 'New Challan');

    const existing = await Booking.findById(req.params.id).select('odometerStart');
    if (!existing) return res.status(404).json({ success: false, message: 'Booking not found' });

    const mediaDocs = await BookingMedia.find({
      bookingId: req.params.id,
      type: stage === 'pickup' ? 'pickup_photos' : 'return_photos',
    }).select('urls');
    const hasPhoto = mediaDocs.some((m) => (m.urls || []).some((u) => !isVideoUrl(u)));
    if (!hasPhoto) missing.push(stage === 'pickup' ? 'Handover Photo' : 'Return Photo');

    if (missing.length) {
      return res.status(400).json({
        success: false,
        message: `Required before saving the ${stage}: ${missing.join(', ')}`,
        missing,
      });
    }
    // An odometer can never run backwards — a return reading below the
    // pickup reading is a typing mistake that would corrupt the KM bill.
    if (stage === 'return' && existing.odometerStart != null && odoNum < existing.odometerStart) {
      return res.status(400).json({
        success: false,
        message: `Return odometer (${odoNum} km) cannot be lower than the pickup odometer (${existing.odometerStart} km)`,
        missing: ['Odometer (km)'],
      });
    }

    const update = {
      [`${field}.fuel`]: fuelNum,
      [`${field}.odometer`]: odoNum,
      [`${field}.challan`]: challan,
      [`${field}.damage`]: damage,
      [`${field}.extras`]: extras,
      [`${field}.tyres`]: tyres,
      [`${field}.ac`]: ac,
      [`${field}.documents`]: documents,
      [`${field}.recordedAt`]: new Date(),
    };
    if (stage === 'pickup') update.odometerStart = odoNum;
    if (stage === 'return') update.odometerEnd = odoNum;

    const booking = await Booking.findByIdAndUpdate(req.params.id, { $set: update }, { new: true })
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type')
      .populate('cityId', 'name');

    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    return res.json({ success: true, data: booking });
  } catch (error) {
    console.error('admin updateVehicleVerification error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save verification' });
  }
};

const closeBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id).populate('carId', 'regularPrice extraKmRate');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    const {
      startingMeter, closingMeter, kmsLimit, extraKmRate, actualReturnTime, lateHourRate,
      pickupCharges, dropCharges, fastagStateTax, allStateChallan, overspeedingFine, fuelCharges, damageCharges, washingCharges, notes,
      discountType, discountValue,
    } = req.body;

    const num = (v) => (v === undefined || v === '' || v === null ? 0 : Number(v));

    const effectiveExtraKmRate = (extraKmRate === undefined || extraKmRate === '') ? (booking.carId?.extraKmRate || 0) : num(extraKmRate);
    const effectiveLateHourRate = (lateHourRate === undefined || lateHourRate === '') ? (booking.carId?.regularPrice || 0) : num(lateHourRate);

    if (booking.odometerStart === undefined || booking.odometerStart === null) {
      if (startingMeter === undefined || startingMeter === '') {
        return res.status(400).json({ success: false, message: 'Starting (pickup) meter reading is required — it was never recorded for this booking' });
      }
      booking.odometerStart = num(startingMeter);
    }

    if (closingMeter === undefined || closingMeter === '') {
      return res.status(400).json({ success: false, message: 'Closing meter reading is required' });
    }

    const totalKms = Math.max(0, num(closingMeter) - booking.odometerStart);
    const limit = num(kmsLimit);
    const extraKms = Math.max(0, totalKms - limit);
    const extraKmCharge = extraKms * effectiveExtraKmRate;

    // Late return — car came back after the scheduled endTime. Charged in
    // whole hours at the given hourly rate (defaults to the car's own
    // hourly rental rate on the frontend, but always editable).
    let lateHours = 0;
    let lateCharges = 0;
    const returnTime = actualReturnTime ? new Date(actualReturnTime) : null;
    if (returnTime && !isNaN(returnTime) && returnTime > booking.endTime) {
      lateHours = Math.ceil((returnTime - booking.endTime) / (60 * 60 * 1000));
      lateCharges = lateHours * effectiveLateHourRate;
    }

    const charges = {
      pickupCharges: num(pickupCharges),
      dropCharges: num(dropCharges),
      fastagStateTax: num(fastagStateTax),
      allStateChallan: num(allStateChallan),
      overspeedingFine: num(overspeedingFine),
      fuelCharges: num(fuelCharges),
      damageCharges: num(damageCharges),
      washingCharges: num(washingCharges),
    };
    const extraChargesTotal = Object.values(charges).reduce((a, b) => a + b, 0);

    const rentalAmount = booking.bookingFare || 0;
    const effectiveDiscountType = discountType === 'percentage' ? 'percentage' : 'fixed';
    const rawDiscountValue = num(discountValue);
    if (rawDiscountValue < 0) {
      return res.status(400).json({ success: false, message: 'Discount value cannot be negative' });
    }
    let discountAmount = 0;
    if (effectiveDiscountType === 'percentage') {
      if (rawDiscountValue > 100) {
        return res.status(400).json({ success: false, message: 'Discount percentage cannot exceed 100%' });
      }
      discountAmount = Math.round((rentalAmount * rawDiscountValue) / 100);
    } else {
      discountAmount = Math.round(rawDiscountValue);
    }
    if (discountAmount > rentalAmount) {
      return res.status(400).json({ success: false, message: 'Discount cannot exceed the rental amount' });
    }

    const totalCharges = Math.round(
      (booking.bookingFare || 0) + (booking.gst || 0) - (booking.discount || 0) - discountAmount +
      (booking.doorstepCharge || 0) + extraKmCharge + lateCharges + extraChargesTotal
    );
    if (totalCharges < 0) {
      return res.status(400).json({ success: false, message: 'Final payable amount cannot be negative — reduce the discount' });
    }
    const advancePaid = booking.amountPaid || 0;
    const settlementAmount = totalCharges - advancePaid;

    // Re-closing an already-closed booking (e.g. correcting a meter reading)
    // must not silently wipe a refund that was already marked paid.
    const existingRefundPaid = booking.closingBill?.refundPaid || false;
    const existingRefundPaidAt = booking.closingBill?.refundPaidAt;

    booking.odometerEnd = num(closingMeter);
    booking.extraKmCharge = extraKmCharge;
    booking.status = 'completed';
    // Keep the canonical balanceDue field (used by the main Bookings list and
    // every other balance display) in sync with the closing-bill settlement —
    // without this, closing a booking with extra charges/late fees/a discount
    // would leave the list showing the stale pre-closing due amount. Can go
    // negative, meaning a refund is owed to the customer.
    booking.balanceDue = settlementAmount;
    booking.closingBill = {
      totalKms, kmsLimit: limit, extraKms, extraKmRate: effectiveExtraKmRate,
      actualReturnTime: returnTime && !isNaN(returnTime) ? returnTime : undefined,
      lateHours, lateHourRate: effectiveLateHourRate, lateCharges,
      ...charges,
      discountType: effectiveDiscountType, discountValue: rawDiscountValue, discountAmount,
      totalCharges, advancePaid, settlementAmount,
      notes: notes || '',
      closedAt: new Date(),
      closedBy: req.admin ? { id: req.admin._id, name: req.admin.name } : undefined,
      refundPaid: existingRefundPaid,
      refundPaidAt: existingRefundPaidAt,
    };

    await booking.save();
    // Damage / challan / fine lines become (or update) Loss Register records.
    // Never throws — a loss-register problem must not fail the close.
    await lossService.syncFromClosingBill(booking, req.admin);
    const populated = await Booking.findById(booking._id)
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type')
      .populate('cityId', 'name');

    return res.json({ success: true, data: populated });
  } catch (error) {
    console.error('admin closeBooking error:', error);
    return res.status(500).json({ success: false, message: 'Failed to close booking' });
  }
};

// PATCH /api/admin/bookings/:id/refund-paid — manual confirmation that a
// computed refund was actually paid out to the customer (cash/UPI/bank,
// outside this system). No payment API is called here by design.
const markRefundPaid = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!booking.closingBill || booking.closingBill.settlementAmount === undefined || booking.closingBill.settlementAmount >= 0) {
      return res.status(400).json({ success: false, message: 'No refund is due on this booking' });
    }
    booking.closingBill.refundPaid = true;
    booking.closingBill.refundPaidAt = new Date();
    await booking.save();
    return res.json({ success: true, data: booking });
  } catch (error) {
    console.error('admin markRefundPaid error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update refund status' });
  }
};

const addBookingPayment = async (req, res) => {
  try {
    const { amount, mode, date, note } = req.body;
    const numAmount = Number(amount);
    if (!amount || isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Enter a valid payment amount' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Payment screenshot is required' });
    }

    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    const screenshotUrl = getFileUrl(req.file);
    const paymentDate = date && !isNaN(new Date(date).getTime()) ? new Date(date) : new Date();

    booking.payments.push({
      amount: numAmount,
      date: paymentDate,
      mode: mode || 'upi',
      screenshotUrl,
      note: note || '',
    });
    booking.amountPaid = (booking.amountPaid || 0) + numAmount;
    booking.balanceDue = (booking.totalAmount || 0) - booking.amountPaid;
    await booking.save();

    const populated = await Booking.findById(booking._id)
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type regularPrice weekendPrice')
      .populate('cityId', 'name');

    return res.json({ success: true, data: populated });
  } catch (error) {
    console.error('admin addBookingPayment error:', error);
    return res.status(500).json({ success: false, message: 'Failed to record payment' });
  }
};

// DELETE /api/admin/bookings/:id/payments/:paymentId — undo a mis-entered
// payment record, reversing it out of amountPaid/balanceDue.
const deleteBookingPayment = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    const payment = booking.payments.id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success: false, message: 'Payment entry not found' });

    booking.amountPaid = Math.max(0, (booking.amountPaid || 0) - payment.amount);
    booking.balanceDue = (booking.totalAmount || 0) - booking.amountPaid;
    payment.deleteOne();
    await booking.save();

    const populated = await Booking.findById(booking._id)
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type regularPrice weekendPrice')
      .populate('cityId', 'name');

    return res.json({ success: true, data: populated });
  } catch (error) {
    console.error('admin deleteBookingPayment error:', error);
    return res.status(500).json({ success: false, message: 'Failed to remove payment' });
  }
};

// POST /api/admin/bookings/:id/closing-bill/send-whatsapp — upload closing-bill PDF + send via WhatsApp
const sendClosingBillWhatsApp = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Bill PDF file required' });

    const booking = await Booking.findById(req.params.id)
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!booking.closingBill?.closedAt) {
      return res.status(400).json({ success: false, message: 'Close the booking before sending the final bill' });
    }

    const mobile = booking.userId?.mobile;
    if (!mobile || String(mobile).startsWith('google_')) {
      return res.status(400).json({ success: false, message: 'Customer has no valid WhatsApp number on file' });
    }

    const mediaUrl = getFileUrl(req.file);
    const result = await sendClosingBillToUser(mobile, booking.userId?.name || 'Customer', booking, booking.carId, mediaUrl);
    if (!result.success) {
      return res.status(502).json({ success: false, message: result.error || 'Failed to send bill via WhatsApp' });
    }

    booking.closingBill.billPdfUrl = mediaUrl;
    booking.closingBill.billSentAt = new Date();
    await booking.save();

    return res.json({ success: true });
  } catch (error) {
    console.error('admin sendClosingBillWhatsApp error:', error);
    return res.status(500).json({ success: false, message: 'Failed to send bill' });
  }
};

// POST /api/admin/bookings/:id/invoice/send-whatsapp — upload PDF + send via WhatsApp
const sendInvoiceWhatsApp = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Invoice PDF file required' });

    const booking = await Booking.findById(req.params.id)
      .populate('userId', 'name mobile email')
      .populate('carId', 'name registrationNo type');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    const mobile = booking.userId?.mobile;
    if (!mobile || String(mobile).startsWith('google_')) {
      return res.status(400).json({ success: false, message: 'Customer has no valid WhatsApp number on file' });
    }

    const mediaUrl = getFileUrl(req.file);
    const result = await sendBookingInvoiceToUser(mobile, booking.userId?.name || 'Customer', booking, booking.carId, mediaUrl);
    if (!result.success) {
      return res.status(502).json({ success: false, message: result.error || 'Failed to send invoice via WhatsApp' });
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('admin sendInvoiceWhatsApp error:', error);
    return res.status(500).json({ success: false, message: 'Failed to send invoice' });
  }
};

module.exports = { getAllBookings, getSchedule, getClosingBills, getBookingDetail, createOfflineBooking, exportBookings, updateBookingStatus, updateBooking, extendBooking, deleteBooking, updateVehicleVerification, sendInvoiceWhatsApp, closeBooking, markRefundPaid, sendClosingBillWhatsApp, addBookingPayment, deleteBookingPayment };
