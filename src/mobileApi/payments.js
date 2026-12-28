const Booking = require('../models/Booking');
const Coupon = require('../models/Coupon');
const User = require('../models/User');
const { MobileCheckout } = require('./MobileCheckout');
const { mobile10 } = require('./util');

const WINDOW_HOURS = Number(process.env.MOBILE_PAYMENT_WINDOW_HOURS || 6);

// Amounts (in rupees) the app could have charged for a given payable.
const candidateAmounts = (payable) => {
  const set = new Set();
  [payable, Math.floor(payable / 10), Math.ceil(payable / 10), Math.round(payable / 10)].forEach((a) => {
    // ±1 rupee: tolerates rounding differences in the app's own integer maths
    [a - 1, a, a + 1].forEach((x) => { if (x > 0) set.add(x); });
  });
  return set;
};

// Pulls recent payments from Razorpay. Replaceable in tests (module.exports.fetchPayments).
const fetchPayments = async ({ from, to }) => {
  const { getRazorpay } = require('../services/razorpay');
  const rzp = getRazorpay();
  const out = [];
  for (let skip = 0; skip < 300; skip += 100) {
    const page = await rzp.payments.all({ from, to, count: 100, skip });
    const items = (page && page.items) || [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
};

/**
 * Looks for the Razorpay payment behind this checkout.
 * Returns { payment } | { payment: null } | { error }.
 */
const findPayment = async (checkout, user) => {
  const created = Math.floor(new Date(checkout.createdAt).getTime() / 1000) - 120;
  const now = Math.floor(Date.now() / 1000);
  let items;
  try {
    items = await module.exports.fetchPayments({ from: created, to: now + 60 });
  } catch (e) {
    return { error: e && e.message ? e.message : 'Razorpay lookup failed' };
  }
  const wanted = candidateAmounts(checkout.payable);
  const mine = mobile10(user.mobile);

  // payment ids already used by some booking / checkout
  const ids = items.map((p) => p.id);
  const usedBookings = await Booking.find({ razorpayPaymentId: { $in: ids } }).select('razorpayPaymentId');
  const usedCheckouts = await MobileCheckout.find({ paymentId: { $in: ids } }).select('paymentId');
  const used = new Set([...usedBookings.map((b) => b.razorpayPaymentId), ...usedCheckouts.map((c) => c.paymentId)]);

  const match = items
    .filter((p) => p.status === 'captured' && !used.has(p.id))
    .filter((p) => mobile10(p.contact) === mine)
    .filter((p) => wanted.has(Math.round(Number(p.amount) / 100)))
    .filter((p) => Number(p.created_at) >= created)
    .sort((a, b) => a.created_at - b.created_at)[0];
  return { payment: match || null };
};

/**
 * Confirms the booking for a matched payment. Atomic: only the call that flips
 * pending -> confirmed does the follow-up work, so a double call (the app's
 * own call + the reconciler) can never double-count coupons or notifications.
 */
const confirmWithPayment = async (checkout, payment) => {
  const paid = Math.round(Number(payment.amount) / 100);
  const booking = await Booking.findById(checkout.bookingRef);
  if (!booking || booking.isDeleted) return { ok: false, reason: 'Booking not found' };
  if (booking.status !== 'pending') return { ok: booking.status === 'confirmed', already: true };

  // The app charges 5% less than net_payable; honour what the customer saw.
  const appDiscount = Math.max(0, checkout.netPayable - checkout.payable);
  const newTotal = checkout.payable;

  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, status: 'pending' },
    {
      $set: {
        status: 'confirmed',
        razorpayPaymentId: payment.id,
        paymentMode: 'online',
        amountPaid: paid,
        totalAmount: newTotal,
        tokenAmount: Math.min(booking.tokenAmount, newTotal),
        balanceDue: Math.max(0, newTotal - paid),
        discount: (booking.discount || 0) + appDiscount,
      },
    },
    { new: true }
  ).populate('carId').populate('userId');
  if (!updated) return { ok: true, already: true };

  await MobileCheckout.updateOne(
    { _id: checkout._id },
    { $set: { state: 'confirmed', paymentId: payment.id, paidAmount: paid } }
  );

  try {
    if (updated.couponCode) await Coupon.findOneAndUpdate({ code: updated.couponCode }, { $inc: { usedCount: 1 } });
    await User.findByIdAndUpdate(updated.userId._id, { $inc: { totalBookings: 1 } });
  } catch (e) {
    console.error('[mobileApi] post-confirm counters failed (non-fatal):', e.message);
  }

  // Same notifications the website sends on a confirmed booking — never fatal.
  try {
    const user = updated.userId;
    const car = updated.carId;
    const { sendBookingConfirmation } = require('../services/email');
    const { sendBookingConfirmationSms } = require('../services/sms');
    const { notifyAdminNewBooking, sendBookingConfirmedV2ToUser } = require('../services/whatsapp');
    if (user && user.email) await sendBookingConfirmation(user, updated, car);
    if (user && user.mobile && !String(user.mobile).startsWith('google_')) {
      await sendBookingConfirmationSms(user.mobile, updated.bookingId, car.name);
      await sendBookingConfirmedV2ToUser(user, updated, car);
    }
    await notifyAdminNewBooking(updated);
  } catch (e) {
    console.error('[mobileApi] confirmation notifications failed (non-fatal):', e.message);
  }
  return { ok: true };
};

// One verification attempt for a checkout row. Returns 'confirmed' | 'pending' | 'error'
const verifyCheckout = async (checkout) => {
  const user = await User.findById(checkout.userId);
  if (!user) return 'error';
  const found = await findPayment(checkout, user);
  await MobileCheckout.updateOne({ _id: checkout._id }, { $inc: { attempts: 1 } });
  if (found.error) return 'error';
  if (!found.payment) return 'pending';
  const result = await confirmWithPayment(checkout, found.payment);
  return result.ok ? 'confirmed' : 'error';
};

// Background reconciler: re-checks claimed-but-unmatched payments.
const reconcileOnce = async () => {
  const since = new Date(Date.now() - WINDOW_HOURS * 3600 * 1000);
  const rows = await MobileCheckout.find({ state: 'paid_reported', reportedPaidAt: { $gte: since } }).limit(50);
  let confirmed = 0;
  for (const row of rows) {
    try {
      if ((await verifyCheckout(row)) === 'confirmed') confirmed += 1;
    } catch (e) {
      console.error('[mobileApi] reconcile error:', e.message);
    }
  }
  // Anything still unmatched after the window needs a human look.
  await MobileCheckout.updateMany(
    { state: 'paid_reported', reportedPaidAt: { $lt: since } },
    { $set: { state: 'unverified' } }
  );
  return { checked: rows.length, confirmed };
};

let timer = null;
const startReconciler = () => {
  if (timer || process.env.MOBILE_RECONCILE === 'off' || process.env.NODE_ENV === 'test') return;
  const every = Number(process.env.MOBILE_RECONCILE_SECONDS || 120) * 1000;
  timer = setInterval(() => {
    reconcileOnce().catch((e) => console.error('[mobileApi] reconcile failed:', e.message));
  }, every);
  if (timer.unref) timer.unref();
};

module.exports = {
  fetchPayments, findPayment, confirmWithPayment, verifyCheckout, reconcileOnce, startReconciler, candidateAmounts,
};
