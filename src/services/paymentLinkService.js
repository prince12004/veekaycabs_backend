const PaymentLink = require('../models/PaymentLink');
const Booking = require('../models/Booking');
const TempoBooking = require('../models/TempoBooking');
const LossRecord = require('../models/LossRecord');
const { getRazorpay } = require('./razorpay');
const lossService = require('./lossService');

// Razorpay payment links. A link is paid when Razorpay's `payment_link.paid`
// webhook arrives OR when someone (or the daily job) asks Razorpay for its
// status — whichever comes first. markPaid() is idempotent, so the second
// one is a no-op and the payment is never recorded twice.

const DAY = 24 * 60 * 60 * 1000;
const fmt = (n) => `Rs. ${Math.round(n || 0).toLocaleString('en-IN')}`;

const isConfigured = () =>
  !!process.env.RAZORPAY_KEY_ID && !!process.env.RAZORPAY_KEY_SECRET
  && process.env.RAZORPAY_KEY_ID !== 'placeholder';

const e164 = (mobile) => {
  const d = String(mobile || '').replace(/\D/g, '').slice(-10);
  return d.length === 10 ? `+91${d}` : null;
};

class LinkError extends Error {}

// Works out what a link settles and who pays it, from whatever it was
// created against. A loss raised by a closing bill is part of that bill's
// settlement, so its link pays the BOOKING (which re-syncs the loss);
// any other loss is paid directly.
const resolveTarget = async ({ lossRecordId, bookingId, tempoBookingId }) => {
  if (lossRecordId) {
    const loss = await LossRecord.findOne({ _id: lossRecordId, isDeleted: { $ne: true } })
      .populate('userId', 'name mobile email').lean();
    if (!loss) throw new LinkError('Loss record not found');
    if (loss.companyLiability || !loss.userId) throw new LinkError('This loss has no customer to pay it');
    if (LossRecord.needsMatchCheck(loss)) throw new LinkError('Confirm that this challan belongs to this customer first (open the record)');
    if ((loss.outstanding || 0) <= 0) throw new LinkError('Nothing is outstanding on this loss');
    const fromBill = loss.source === 'closing_bill';
    // Unpaid closing-bill money counts against the loss lines first, so the
    // loss only clears once the booking's WHOLE balance is paid — suggest
    // that balance, not just this loss's share.
    if (fromBill && loss.bookingId) {
      const b = await Booking.findById(loss.bookingId).select('bookingId closingBill.settlementAmount').lean();
      const due = Math.max(loss.outstanding, b?.closingBill?.settlementAmount || 0);
      return { target: 'booking', bookingId: loss.bookingId, lossRecordId: loss._id, user: loss.userId, suggested: due, label: `booking ${b?.bookingId || ''} closing bill`.replace('  ', ' ') };
    }
    if (fromBill && loss.tempoBookingId) {
      const b = await TempoBooking.findById(loss.tempoBookingId).select('bookingId closingBill.settlementAmount').lean();
      const due = Math.max(loss.outstanding, b?.closingBill?.settlementAmount || 0);
      return { target: 'tempo_booking', tempoBookingId: loss.tempoBookingId, lossRecordId: loss._id, user: loss.userId, suggested: due, label: `Tempo booking ${b?.bookingId || ''} closing bill`.replace('  ', ' ') };
    }
    return { target: 'loss', lossRecordId: loss._id, user: loss.userId, suggested: loss.outstanding, label: loss.lossId };
  }
  if (bookingId) {
    const b = await Booking.findById(bookingId).populate('userId', 'name mobile email').lean();
    if (!b || b.isDeleted) throw new LinkError('Booking not found');
    const due = b.closingBill?.closedAt ? b.closingBill.settlementAmount : b.balanceDue;
    return { target: 'booking', bookingId: b._id, user: b.userId, suggested: Math.max(0, due || 0), label: `booking ${b.bookingId}` };
  }
  if (tempoBookingId) {
    const b = await TempoBooking.findById(tempoBookingId).populate('userId', 'name mobile email').lean();
    if (!b || b.isDeleted) throw new LinkError('Tempo booking not found');
    const due = b.closingBill?.closedAt ? b.closingBill.settlementAmount : b.balanceDue;
    return { target: 'tempo_booking', tempoBookingId: b._id, user: b.userId, suggested: Math.max(0, due || 0), label: `Tempo booking ${b.bookingId}` };
  }
  return { target: 'none', user: null, suggested: 0 };
};

const createLink = async (input, admin) => {
  if (!isConfigured()) throw new LinkError('Razorpay is not configured (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET)');
  const t = await resolveTarget(input);
  const amount = Math.round(Number(input.amount ?? t.suggested));
  if (!Number.isFinite(amount) || amount < 1) throw new LinkError('Enter an amount of at least Rs. 1');
  if (amount > 500000) throw new LinkError('Amount is too large for a payment link');

  const name = (input.customerName || t.user?.name || '').trim();
  const mobile = input.customerMobile || t.user?.mobile;
  const contact = e164(mobile);
  if (!contact) throw new LinkError('A valid 10-digit customer mobile is required');
  const email = (input.customerEmail || t.user?.email || '').trim() || undefined;
  const purpose = String(input.purpose || '').trim() || `Payment for ${t.label || 'Veekay Cabs'}`;
  const days = Math.min(30, Math.max(1, Number(input.expiresInDays) || 7));
  const expiresAt = new Date(Date.now() + days * DAY);

  const pl = await PaymentLink.create({
    target: t.target,
    bookingId: t.bookingId,
    tempoBookingId: t.tempoBookingId,
    lossRecordId: t.lossRecordId,
    userId: t.user?._id,
    customerName: name || undefined,
    customerMobile: contact,
    customerEmail: email,
    amount,
    purpose: purpose.slice(0, 200),
    expiresAt,
    createdBy: admin ? { id: admin._id, name: admin.name } : undefined,
  });

  try {
    const rp = await getRazorpay().paymentLink.create({
      amount: amount * 100,
      currency: 'INR',
      description: pl.purpose,
      reference_id: String(pl._id), // ties Razorpay's record back to ours
      expire_by: Math.floor(expiresAt.getTime() / 1000),
      customer: { name: name || 'Customer', contact, ...(email ? { email } : {}) },
      notify: { sms: true, email: !!email },
      reminder_enable: true,
      notes: { paymentLinkId: String(pl._id), target: t.target },
    });
    pl.razorpayLinkId = rp.id;
    pl.link = rp.short_url;
    await pl.save();
  } catch (err) {
    await pl.deleteOne();
    const msg = err?.error?.description || err?.message || 'Razorpay rejected the payment link';
    throw new LinkError(msg);
  }

  if (pl.lossRecordId) {
    const loss = await LossRecord.findById(pl.lossRecordId);
    if (loss) {
      lossService.addHistory(loss, 'Payment link sent', admin, `${fmt(amount)} · ${pl.link}`);
      await loss.save();
    }
  }
  return pl;
};

// Applies a payment to whatever the link settles. Exactly once per link.
const markPaid = async (linkId, { paymentId, amountPaid, paidAt } = {}) => {
  const claimed = await PaymentLink.findOneAndUpdate(
    { _id: linkId, status: { $ne: 'paid' } },
    { $set: { status: 'paid', paidAt: paidAt || new Date(), amountPaid, razorpayPaymentId: paymentId } },
    { new: true },
  );
  if (!claimed) return { alreadyRecorded: true };
  const pl = claimed;
  const amount = Math.round(Number(amountPaid ?? pl.amount));
  const note = `Razorpay payment link ${pl.razorpayLinkId || ''}${paymentId ? ` · ${paymentId}` : ''}`.trim();
  const actor = pl.createdBy?.id ? { _id: pl.createdBy.id, name: 'Razorpay' } : null;

  if (pl.target === 'booking' && pl.bookingId) {
    const b = await Booking.findById(pl.bookingId);
    if (b) {
      b.payments.push({ amount, date: pl.paidAt, mode: 'online', note, paymentLinkId: pl._id });
      b.amountPaid = (b.amountPaid || 0) + amount;
      if (b.closingBill?.closedAt) {
        b.closingBill.advancePaid = b.amountPaid;
        b.closingBill.settlementAmount = (b.closingBill.totalCharges || 0) - b.amountPaid;
        b.balanceDue = b.closingBill.settlementAmount;
      } else {
        b.balanceDue = (b.totalAmount || 0) - b.amountPaid;
      }
      await b.save();
      await lossService.syncFromClosingBill(b, actor);
    }
  } else if (pl.target === 'tempo_booking' && pl.tempoBookingId) {
    const b = await TempoBooking.findById(pl.tempoBookingId);
    if (b) {
      b.amountPaid = (b.amountPaid || 0) + amount;
      if (b.closingBill?.closedAt) {
        b.closingBill.advancePaid = b.amountPaid;
        b.closingBill.settlementAmount = (b.closingBill.totalCharges || 0) - b.amountPaid;
        b.balanceDue = b.closingBill.settlementAmount;
      } else {
        b.balanceDue = (b.totalAmount || 0) - b.amountPaid;
      }
      b.notes = [b.notes, `${new Date().toISOString().slice(0, 10)}: ${fmt(amount)} received — ${note}`].filter(Boolean).join('\n');
      await b.save();
      await lossService.syncFromTempoClosingBill(b, actor);
    }
  } else if (pl.target === 'loss' && pl.lossRecordId) {
    const loss = await LossRecord.findById(pl.lossRecordId);
    if (loss && !loss.recoveries.some((r) => String(r.paymentLinkId) === String(pl._id))) {
      loss.recoveries.push({ amount, source: 'customer', mode: 'payment_link', date: pl.paidAt, note, paymentLinkId: pl._id });
      lossService.addHistory(loss, 'Paid via payment link', null, `${fmt(amount)} received`);
      await loss.save();
    }
  }
  // A booking-targeted link raised from a loss: note it on the loss too
  // (the money itself arrives through the booking re-sync above).
  if (pl.target !== 'loss' && pl.lossRecordId) {
    const loss = await LossRecord.findById(pl.lossRecordId);
    if (loss) {
      lossService.addHistory(loss, 'Paid via payment link', null, `${fmt(amount)} received against the booking`);
      await loss.save();
    }
  }
  return { recorded: true, link: pl };
};

const STATUS_MAP = { created: 'created', partially_paid: 'created', paid: 'paid', expired: 'expired', cancelled: 'cancelled' };

// Asks Razorpay for a link's status and applies it.
const refresh = async (pl) => {
  if (!pl.razorpayLinkId || !isConfigured()) return pl;
  const rp = await getRazorpay().paymentLink.fetch(pl.razorpayLinkId);
  const status = STATUS_MAP[rp.status] || pl.status;
  if (status === 'paid' && pl.status !== 'paid') {
    const pay = (rp.payments || []).find((p) => p.status === 'captured') || (rp.payments || [])[0];
    await markPaid(pl._id, {
      paymentId: pay?.payment_id,
      amountPaid: (rp.amount_paid || rp.amount) / 100,
      paidAt: pay?.created_at ? new Date(pay.created_at * 1000) : new Date(),
    });
  } else if (status !== pl.status && pl.status !== 'paid') {
    await PaymentLink.updateOne({ _id: pl._id }, { $set: { status, ...(status === 'cancelled' ? { cancelledAt: new Date() } : {}) } });
  }
  await PaymentLink.updateOne({ _id: pl._id }, { $set: { lastCheckedAt: new Date() } });
  return PaymentLink.findById(pl._id);
};

const cancel = async (pl) => {
  if (pl.status !== 'created') throw new LinkError(`A ${pl.status} link can't be cancelled`);
  if (pl.razorpayLinkId && isConfigured()) {
    try {
      await getRazorpay().paymentLink.cancel(pl.razorpayLinkId);
    } catch (err) {
      // It may have been paid a moment ago — look before giving up.
      const fresh = await refresh(pl).catch(() => null);
      if (fresh?.status === 'paid') throw new LinkError('This link has just been paid, so it was not cancelled');
      throw new LinkError(err?.error?.description || 'Razorpay could not cancel this link');
    }
  }
  pl.status = 'cancelled';
  pl.cancelledAt = new Date();
  await pl.save();
  return pl;
};

// Webhook: payment_link.paid / .expired / .cancelled
const handleWebhook = async (eventType, payload) => {
  const entity = payload?.payment_link?.entity;
  if (!entity?.id) return;
  const pl = await PaymentLink.findOne({ razorpayLinkId: entity.id });
  if (!pl) return;
  if (eventType === 'payment_link.paid') {
    const pay = payload?.payment?.entity;
    await markPaid(pl._id, {
      paymentId: pay?.id,
      amountPaid: (entity.amount_paid || entity.amount) / 100,
      paidAt: pay?.created_at ? new Date(pay.created_at * 1000) : new Date(),
    });
  } else if ((eventType === 'payment_link.expired' || eventType === 'payment_link.cancelled') && pl.status === 'created') {
    pl.status = eventType === 'payment_link.expired' ? 'expired' : 'cancelled';
    if (pl.status === 'cancelled') pl.cancelledAt = new Date();
    await pl.save();
  }
};

// Daily safety net for when the webhook isn't set up or a call was missed.
const refreshOpenLinks = async () => {
  if (!isConfigured()) return { checked: 0 };
  const open = await PaymentLink.find({ status: 'created', razorpayLinkId: { $ne: null } }).sort({ createdAt: 1 }).limit(200);
  let paid = 0;
  for (const pl of open) {
    try {
      const fresh = await refresh(pl);
      if (fresh?.status === 'paid') paid += 1;
    } catch (err) {
      console.error(`[PaymentLinks] refresh ${pl.razorpayLinkId}:`, err?.error?.description || err.message);
    }
  }
  return { checked: open.length, paid };
};

module.exports = { isConfigured, resolveTarget, createLink, markPaid, refresh, cancel, handleWebhook, refreshOpenLinks, LinkError };
