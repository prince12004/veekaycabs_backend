const mongoose = require('mongoose');
const PaymentLink = require('../../models/PaymentLink');
const Booking = require('../../models/Booking');
const TempoBooking = require('../../models/TempoBooking');
const svc = require('../../services/paymentLinkService');

const isId = (v) => mongoose.isValidObjectId(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fail = (res, err, fallback) => {
  if (err instanceof svc.LinkError) return res.status(400).json({ success: false, message: err.message });
  console.error(fallback, err);
  return res.status(500).json({ success: false, message: fallback });
};

const POPULATE = [
  { path: 'bookingId', select: 'bookingId' },
  { path: 'tempoBookingId', select: 'bookingId' },
  { path: 'lossRecordId', select: 'lossId type' },
];

// GET /api/admin/payment-links?status=&search=&lossRecordId=&bookingId=
const list = async (req, res) => {
  try {
    const filter = {};
    const statuses = String(req.query.status || '').split(',').filter((s) => ['created', 'paid', 'expired', 'cancelled'].includes(s));
    if (statuses.length) filter.status = { $in: statuses };
    if (isId(req.query.lossRecordId)) filter.lossRecordId = req.query.lossRecordId;
    if (isId(req.query.bookingId)) filter.bookingId = req.query.bookingId;
    if (isId(req.query.tempoBookingId)) filter.tempoBookingId = req.query.tempoBookingId;
    if (req.query.search && String(req.query.search).trim()) {
      const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
      const [bookings, tempoBookings] = await Promise.all([
        Booking.find({ bookingId: rx }).select('_id').limit(100).lean(),
        TempoBooking.find({ bookingId: rx }).select('_id').limit(100).lean(),
      ]);
      filter.$or = [
        { customerName: rx }, { customerMobile: rx }, { purpose: rx }, { razorpayLinkId: rx },
        { bookingId: { $in: bookings.map((b) => b._id) } },
        { tempoBookingId: { $in: tempoBookings.map((b) => b._id) } },
      ];
    }
    const rows = await PaymentLink.find(filter).populate(POPULATE).sort({ createdAt: -1 }).limit(300).lean();
    const all = await PaymentLink.aggregate([{ $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' }, paid: { $sum: { $ifNull: ['$amountPaid', 0] } } } }]);
    const by = Object.fromEntries(all.map((a) => [a._id, a]));
    return res.json({
      success: true,
      data: rows,
      configured: svc.isConfigured(),
      totals: {
        pendingAmount: by.created?.amount || 0,
        pendingCount: by.created?.count || 0,
        collected: by.paid?.paid || 0,
        expiredCount: (by.expired?.count || 0) + (by.cancelled?.count || 0),
      },
    });
  } catch (err) {
    return fail(res, err, 'Failed to load payment links');
  }
};

// GET /api/admin/payment-links/prefill?lossRecordId=|bookingCode=|tempoBookingCode=
// What a new link would settle, who pays it and the suggested amount.
const prefill = async (req, res) => {
  try {
    const input = {};
    if (isId(req.query.lossRecordId)) input.lossRecordId = req.query.lossRecordId;
    else if (req.query.bookingCode) {
      const code = String(req.query.bookingCode).trim();
      const b = await Booking.findOne({ bookingId: code }).select('_id').lean();
      const tb = b ? null : await TempoBooking.findOne({ bookingId: code }).select('_id').lean();
      if (!b && !tb) return res.status(404).json({ success: false, message: 'No booking with that ID' });
      if (b) input.bookingId = b._id; else input.tempoBookingId = tb._id;
    }
    const t = await svc.resolveTarget(input);
    return res.json({
      success: true,
      data: {
        target: t.target,
        bookingId: t.bookingId, tempoBookingId: t.tempoBookingId, lossRecordId: t.lossRecordId,
        customerName: t.user?.name || '', customerMobile: t.user?.mobile && !String(t.user.mobile).startsWith('google_') ? t.user.mobile : '',
        customerEmail: t.user?.email || '',
        amount: Math.round(t.suggested || 0),
        label: t.label || '',
      },
    });
  } catch (err) {
    return fail(res, err, 'Failed to prepare payment link');
  }
};

// POST /api/admin/payment-links
const create = async (req, res) => {
  try {
    const b = req.body || {};
    const pl = await svc.createLink({
      lossRecordId: isId(b.lossRecordId) ? b.lossRecordId : undefined,
      bookingId: isId(b.bookingId) ? b.bookingId : undefined,
      tempoBookingId: isId(b.tempoBookingId) ? b.tempoBookingId : undefined,
      amount: b.amount,
      purpose: b.purpose,
      customerName: b.customerName,
      customerMobile: b.customerMobile,
      customerEmail: b.customerEmail,
      expiresInDays: b.expiresInDays,
    }, req.admin);
    return res.status(201).json({ success: true, data: pl });
  } catch (err) {
    return fail(res, err, 'Failed to create payment link');
  }
};

// POST /api/admin/payment-links/:id/refresh — ask Razorpay for the status now
const refresh = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Payment link not found' });
    const pl = await PaymentLink.findById(req.params.id);
    if (!pl) return res.status(404).json({ success: false, message: 'Payment link not found' });
    const fresh = await svc.refresh(pl);
    return res.json({ success: true, data: fresh });
  } catch (err) {
    return fail(res, err, 'Could not check the link with Razorpay');
  }
};

// POST /api/admin/payment-links/:id/cancel
const cancel = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Payment link not found' });
    const pl = await PaymentLink.findById(req.params.id);
    if (!pl) return res.status(404).json({ success: false, message: 'Payment link not found' });
    const out = await svc.cancel(pl);
    return res.json({ success: true, data: out });
  } catch (err) {
    return fail(res, err, 'Failed to cancel payment link');
  }
};

module.exports = { list, prefill, create, refresh, cancel };
