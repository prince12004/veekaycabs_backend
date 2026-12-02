const TempoBooking = require('../../models/TempoBooking');
const TempoTraveller = require('../../models/TempoTraveller');
const User = require('../../models/User');
const lossService = require('../../services/lossService');
const { getFileUrl } = require('../../middleware/upload');

exports.getAllTempoBookings = async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const filter = { isDeleted: { $ne: true } };
    if (status) filter.status = status;

    const [bookings, total] = await Promise.all([
      TempoBooking.find(filter)
        .populate('userId', 'name mobile email')
        .populate('tempoId', 'name registrationNo seats')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(Number(limit)),
      TempoBooking.countDocuments(filter),
    ]);
    res.json({ success: true, data: bookings, total, page: Number(page) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getTempoBookingById = async (req, res) => {
  try {
    const booking = await TempoBooking.findById(req.params.id)
      .populate('userId', 'name mobile email profilePic')
      .populate('tempoId', 'name registrationNo seats location images pricePerKm pricePerDay');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    res.json({ success: true, data: booking });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.createOfflineTempoBooking = async (req, res) => {
  try {
    const {
      userId, tempoId, tripType, pickupCity, destination, pickupLocation,
      startTime, endTime, totalDays, passengers, baseFare, gst, totalAmount,
      tokenAmount, balanceDue, paymentMode, notes,
    } = req.body;

    const booking = new TempoBooking({
      userId, tempoId, tripType, pickupCity, destination, pickupLocation,
      startTime, endTime, totalDays, passengers: passengers || 1,
      baseFare, gst: gst || 0, totalAmount,
      tokenAmount: tokenAmount || totalAmount,
      balanceDue: balanceDue || 0,
      amountPaid: tokenAmount || totalAmount,
      paymentMode: paymentMode || 'offline_cash',
      status: 'confirmed',
      isOffline: true,
      notes,
    });
    await booking.save();
    res.status(201).json({ success: true, data: booking, message: 'Offline booking created' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.updateTempoBooking = async (req, res) => {
  try {
    // The closing bill only changes through PATCH /:id/close.
    const { closingBill, ...updates } = req.body || {};
    let booking = await TempoBooking.findByIdAndUpdate(req.params.id, updates, { new: true });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    // A payment recorded after closing moves the settlement — keep the bill
    // and the Loss Register in step (same as car bookings).
    if (booking.closingBill?.closedAt && updates.amountPaid !== undefined) {
      booking.closingBill.advancePaid = Number(booking.amountPaid) || 0;
      booking.closingBill.settlementAmount = (booking.closingBill.totalCharges || 0) - booking.closingBill.advancePaid;
      booking.balanceDue = booking.closingBill.settlementAmount;
      await booking.save();
      await lossService.syncFromTempoClosingBill(booking, req.admin);
    }
    res.json({ success: true, data: booking, message: 'Booking updated' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Soft delete: hides it from lists, never wipes the row
exports.deleteTempoBooking = async (req, res) => {
  try {
    const booking = await TempoBooking.findByIdAndUpdate(req.params.id, { isDeleted: true }, { new: true });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    res.json({ success: true, message: 'Booking deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.markCarReceived = async (req, res) => {
  try {
    const booking = await TempoBooking.findByIdAndUpdate(
      req.params.id,
      { carReceived: true, status: 'active' },
      { new: true }
    );
    res.json({ success: true, data: booking });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/admin/tempo-bookings/:id/close — final settlement when the Tempo
// is back: km over the limit, late return, tolls, challans, damage etc.,
// against everything already paid. Re-closing recalculates in place.
exports.closeTempoBooking = async (req, res) => {
  try {
    const booking = await TempoBooking.findById(req.params.id).populate('tempoId', 'pricePerKm pricePerDay');
    if (!booking || booking.isDeleted) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (booking.status === 'cancelled') return res.status(400).json({ success: false, message: 'A cancelled booking cannot be closed' });

    const b = req.body || {};
    const num = (v) => (v === undefined || v === null || v === '' ? 0 : Number(v));
    const money = ['tripFare', 'tollCharges', 'parkingCharges', 'allStateChallan', 'overspeedingFine', 'fuelCharges',
      'damageCharges', 'cleaningCharges', 'discountAmount', 'kmsLimit', 'extraKmRate', 'lateHourRate', 'startingMeter', 'closingMeter'];
    for (const f of money) {
      if (b[f] !== undefined && b[f] !== '' && (!Number.isFinite(Number(b[f])) || Number(b[f]) < 0)) {
        return res.status(400).json({ success: false, message: `${f} must be 0 or more` });
      }
    }

    const startingMeter = num(b.startingMeter);
    const closingMeter = num(b.closingMeter);
    if (b.closingMeter !== undefined && b.closingMeter !== '' && closingMeter < startingMeter) {
      return res.status(400).json({ success: false, message: 'Closing meter cannot be less than the starting meter' });
    }
    const totalKms = closingMeter && startingMeter ? closingMeter - startingMeter : 0;
    const kmsLimit = num(b.kmsLimit);
    // A limit of 0 means "no km limit" — nothing extra is charged.
    const extraKms = kmsLimit > 0 ? Math.max(0, totalKms - kmsLimit) : 0;
    const extraKmRate = b.extraKmRate !== undefined && b.extraKmRate !== '' ? num(b.extraKmRate) : (booking.tempoId?.pricePerKm || 0);
    const extraKmCharges = Math.round(extraKms * extraKmRate);

    let lateHours = 0;
    const returnTime = b.actualReturnTime ? new Date(b.actualReturnTime) : null;
    if (returnTime && !isNaN(returnTime) && returnTime > booking.endTime) {
      lateHours = Math.ceil((returnTime - booking.endTime) / (60 * 60 * 1000));
    }
    const lateHourRate = b.lateHourRate !== undefined && b.lateHourRate !== ''
      ? num(b.lateHourRate)
      : Math.round((booking.tempoId?.pricePerDay || 0) / 24);
    const lateCharges = Math.round(lateHours * lateHourRate);

    // Trip fare defaults to what was quoted, minus the refundable deposit
    // (the public booking flow adds the deposit into totalAmount).
    const tripFare = b.tripFare !== undefined && b.tripFare !== ''
      ? num(b.tripFare)
      : Math.max(0, (booking.totalAmount || 0) - (booking.securityDeposit || 0));
    const lines = {
      tollCharges: num(b.tollCharges), parkingCharges: num(b.parkingCharges), allStateChallan: num(b.allStateChallan),
      overspeedingFine: num(b.overspeedingFine), fuelCharges: num(b.fuelCharges), damageCharges: num(b.damageCharges),
      cleaningCharges: num(b.cleaningCharges),
    };
    const discountAmount = Math.round(num(b.discountAmount));
    if (discountAmount > tripFare) return res.status(400).json({ success: false, message: 'Discount cannot exceed the trip fare' });

    const totalCharges = Math.round(tripFare + extraKmCharges + lateCharges
      + Object.values(lines).reduce((s, v) => s + v, 0) - discountAmount);
    const advancePaid = booking.amountPaid || 0;
    const settlementAmount = totalCharges - advancePaid;

    const prev = booking.closingBill || {};
    booking.closingBill = {
      startingMeter: b.startingMeter !== undefined && b.startingMeter !== '' ? startingMeter : undefined,
      closingMeter: b.closingMeter !== undefined && b.closingMeter !== '' ? closingMeter : undefined,
      totalKms, kmsLimit, extraKms, extraKmRate, extraKmCharges,
      actualReturnTime: returnTime && !isNaN(returnTime) ? returnTime : undefined,
      lateHours, lateHourRate, lateCharges,
      tripFare, ...lines, discountAmount,
      totalCharges, advancePaid, settlementAmount,
      notes: b.notes ? String(b.notes).slice(0, 1000) : '',
      closedAt: new Date(),
      closedBy: req.admin ? { id: req.admin._id, name: req.admin.name } : undefined,
      // Re-closing must not forget a refund that was already paid out.
      refundPaid: prev.refundPaid || false,
      refundPaidAt: prev.refundPaidAt,
    };
    booking.balanceDue = settlementAmount;
    booking.status = 'completed';
    booking.carReceived = true;
    await booking.save();
    await lossService.syncFromTempoClosingBill(booking, req.admin);

    const populated = await TempoBooking.findById(booking._id)
      .populate('userId', 'name mobile email profilePic')
      .populate('tempoId', 'name registrationNo seats location images pricePerKm pricePerDay');
    return res.json({ success: true, data: populated });
  } catch (err) {
    console.error('closeTempoBooking error:', err);
    return res.status(500).json({ success: false, message: 'Failed to close booking' });
  }
};

// PATCH /api/admin/tempo-bookings/:id/refund-paid — the refund owed on the
// closing bill was paid out (outside the system).
exports.markTempoRefundPaid = async (req, res) => {
  try {
    const booking = await TempoBooking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!booking.closingBill?.closedAt || (booking.closingBill.settlementAmount || 0) >= 0) {
      return res.status(400).json({ success: false, message: 'No refund is due on this booking' });
    }
    booking.closingBill.refundPaid = true;
    booking.closingBill.refundPaidAt = new Date();
    await booking.save();
    return res.json({ success: true, data: booking });
  } catch (err) {
    console.error('markTempoRefundPaid error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update refund status' });
  }
};

// GET /api/admin/tempo-bookings/closing-bills — same shape as the car
// closing-bills list so one page can show both (the Tempo comes back as `carId`).
exports.getTempoClosingBills = async (req, res) => {
  try {
    const { from, to, page = 1, limit = 20, search, settlementType } = req.query;
    const conditions = [{ isDeleted: { $ne: true } }, { 'closingBill.closedAt': { $exists: true } }];
    if (from) conditions.push({ 'closingBill.closedAt': { $gte: new Date(`${from}T00:00:00+05:30`) } });
    if (to) conditions.push({ 'closingBill.closedAt': { $lte: new Date(`${to}T23:59:59.999+05:30`) } });
    if (search) {
      const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const [tempos, users] = await Promise.all([
        TempoTraveller.find({ $or: [{ registrationNo: rx }, { name: rx }] }, '_id'),
        User.find({ $or: [{ name: rx }, { mobile: rx }] }, '_id'),
      ]);
      conditions.push({ $or: [{ bookingId: rx }, { tempoId: { $in: tempos.map((t) => t._id) } }, { userId: { $in: users.map((u) => u._id) } }] });
    }
    const baseFilter = { $and: conditions };
    const list = [...conditions];
    if (settlementType === 'due') list.push({ 'closingBill.settlementAmount': { $gt: 0 } });
    else if (settlementType === 'refund') list.push({ 'closingBill.settlementAmount': { $lt: 0 }, 'closingBill.refundPaid': { $ne: true } });

    const [total, grandTotal, rows, totalsAgg] = await Promise.all([
      TempoBooking.countDocuments({ $and: list }),
      TempoBooking.countDocuments(baseFilter),
      TempoBooking.find({ $and: list })
        .populate('userId', 'name mobile email')
        .populate('tempoId', 'name registrationNo')
        .sort({ 'closingBill.closedAt': -1 })
        .skip((parseInt(page, 10) - 1) * parseInt(limit, 10))
        .limit(parseInt(limit, 10))
        .lean(),
      TempoBooking.aggregate([
        { $match: baseFilter },
        {
          $group: {
            _id: null,
            totalDue: { $sum: { $cond: [{ $gt: ['$closingBill.settlementAmount', 0] }, '$closingBill.settlementAmount', 0] } },
            totalRefund: {
              $sum: { $cond: [{ $and: [{ $lt: ['$closingBill.settlementAmount', 0] }, { $ne: ['$closingBill.refundPaid', true] }] }, { $abs: '$closingBill.settlementAmount' }, 0] },
            },
          },
        },
      ]),
    ]);
    const data = rows.map((b) => ({ ...b, carId: b.tempoId, isTempo: true }));
    res.json({
      success: true, data, total, grandTotal,
      page: parseInt(page, 10), pages: Math.ceil(total / parseInt(limit, 10)) || 1,
      totalDue: totalsAgg[0]?.totalDue || 0, totalRefund: totalsAgg[0]?.totalRefund || 0,
    });
  } catch (err) {
    console.error('getTempoClosingBills error:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch closing bills' });
  }
};

// POST /api/admin/tempo-bookings/:id/closing-bill/send-whatsapp — the final
// bill PDF (generated in the browser, as for cars) goes to the customer.
exports.sendTempoClosingBillWhatsApp = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'Bill PDF file required' });
    const booking = await TempoBooking.findById(req.params.id)
      .populate('userId', 'name mobile email')
      .populate('tempoId', 'name registrationNo');
    if (!booking || booking.isDeleted) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (!booking.closingBill?.closedAt) {
      return res.status(400).json({ success: false, message: 'Close the booking before sending the final bill' });
    }
    const mobile = booking.userId?.mobile;
    if (!mobile || String(mobile).startsWith('google_')) {
      return res.status(400).json({ success: false, message: 'Customer has no valid WhatsApp number on file' });
    }
    const mediaUrl = getFileUrl(req.file);
    const { sendClosingBillToUser } = require('../../services/whatsapp');
    const result = await sendClosingBillToUser(mobile, booking.userId?.name || 'Customer', booking, booking.tempoId, mediaUrl);
    if (!result.success) {
      return res.status(502).json({ success: false, message: result.error || 'Failed to send bill via WhatsApp' });
    }
    booking.closingBill.billPdfUrl = mediaUrl;
    booking.closingBill.billSentAt = new Date();
    await booking.save();
    return res.json({ success: true, data: { billSentAt: booking.closingBill.billSentAt } });
  } catch (err) {
    console.error('sendTempoClosingBillWhatsApp error:', err);
    return res.status(500).json({ success: false, message: 'Failed to send bill' });
  }
};
