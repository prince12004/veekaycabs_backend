const LossRecord = require('../models/LossRecord');
const Booking = require('../models/Booking');
const TempoBooking = require('../models/TempoBooking');
const PaymentLink = require('../models/PaymentLink');
const lossService = require('./lossService');

// Razorpay disputes (customer chargebacks), received as webhooks:
//   payment.dispute.created | under_review | action_required | won | lost | closed
// Each dispute becomes ONE chargeback loss record (keyed by the dispute id).
// It's filed as company liability — the customer isn't chased automatically —
// and recovered in full if the dispute is won.

const fmt = (n) => `Rs. ${Math.round(n || 0).toLocaleString('en-IN')}`;
const when = (unix) => (unix ? new Date(unix * 1000) : undefined);
const dateText = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '');

// What the disputed payment was for, from our own records.
const findTarget = async (paymentId) => {
  if (!paymentId) return {};
  let booking = await Booking.findOne({ razorpayPaymentId: paymentId }).select('carId userId cityId endTime bookingId');
  let tempoBooking = null;
  if (!booking) tempoBooking = await TempoBooking.findOne({ razorpayPaymentId: paymentId }).select('tempoId userId endTime bookingId');
  if (!booking && !tempoBooking) {
    const pl = await PaymentLink.findOne({ razorpayPaymentId: paymentId }).lean();
    if (pl?.bookingId) booking = await Booking.findById(pl.bookingId).select('carId userId cityId endTime bookingId');
    else if (pl?.tempoBookingId) tempoBooking = await TempoBooking.findById(pl.tempoBookingId).select('tempoId userId endTime bookingId');
    else if (pl?.lossRecordId) {
      const loss = await LossRecord.findById(pl.lossRecordId).select('carId tempoId vehicleType userId cityId').lean();
      if (loss) return { loss };
    }
  }
  return { booking, tempoBooking };
};

const handleWebhook = async (eventType, payload) => {
  const d = payload?.dispute?.entity;
  if (!d?.id) return;
  const paymentId = d.payment_id || payload?.payment?.entity?.id;
  const amount = Math.round(Number(d.amount ?? payload?.payment?.entity?.amount ?? 0) / 100);
  const status = d.status;
  const respondBy = when(d.respond_by);
  const disputeInfo = { disputeId: d.id, paymentId, reasonCode: d.reason_code || d.reason_description, respondBy, phase: d.phase, status };

  let record = await LossRecord.findOne({ 'dispute.disputeId': d.id, isDeleted: { $ne: true } });

  if (!record) {
    const { booking, tempoBooking, loss } = await findTarget(paymentId);
    const vehicle = booking
      ? { vehicleType: 'car', carId: booking.carId, bookingId: booking._id, cityId: booking.cityId }
      : tempoBooking ? { vehicleType: 'tempo', tempoId: tempoBooking.tempoId, tempoBookingId: tempoBooking._id }
        : loss ? { vehicleType: loss.vehicleType || 'car', carId: loss.carId, tempoId: loss.tempoId, cityId: loss.cityId } : { vehicleType: 'car' };
    const ref = booking?.bookingId || tempoBooking?.bookingId;
    try {
      record = await lossService.create({
        type: 'chargeback',
        source: 'razorpay_dispute',
        ...vehicle,
        userId: (booking || tempoBooking || loss)?.userId,
        companyLiability: true,
        incidentDate: when(d.created_at) || new Date(),
        description: [
          `Customer disputed a ${fmt(amount)} payment${ref ? ` for booking ${ref}` : ''} with their bank.`,
          disputeInfo.reasonCode ? `Reason: ${disputeInfo.reasonCode}.` : '',
          respondBy ? `Respond to Razorpay by ${dateText(respondBy)}.` : '',
          !ref ? 'The payment could not be matched to a booking — look it up by the Razorpay payment ID.' : '',
        ].filter(Boolean).join(' '),
        estimatedCost: amount,
        dispute: disputeInfo,
      }, null, 'Dispute raised on Razorpay', `${fmt(amount)} · payment ${paymentId || '—'} · dispute ${d.id}`);
    } catch (err) {
      if (err?.code === 11000) record = await LossRecord.findOne({ 'dispute.disputeId': d.id }); // created concurrently
      else throw err;
    }
    // Disputes have a response deadline — tell the admins straight away.
    if (/created|action_required/.test(eventType)) {
      require('./whatsapp').notifyAdmins(
        `Chargeback alert: a customer disputed a ${fmt(amount)} Razorpay payment${ref ? ` (booking ${ref})` : ''}.` +
        `${respondBy ? ` Respond by ${dateText(respondBy)}.` : ''} See Loss Management → Loss Register.`
      ).catch(() => {});
    }
  }
  if (!record) return;

  // Keep the dispute details current and act on the outcome.
  const prev = record.dispute?.status;
  record.dispute = { ...(record.dispute?.toObject?.() || record.dispute || {}), ...disputeInfo };
  if (eventType.endsWith('.won') || (eventType.endsWith('.closed') && status === 'won')) {
    if (!record.recoveries.some((r) => r.note === 'Dispute won')) {
      record.recoveries.push({ amount: record.cost(), source: 'other', mode: 'other', date: new Date(), note: 'Dispute won' });
      lossService.addHistory(record, 'Dispute won', null, `Razorpay returned the ${fmt(record.cost())}`);
    }
  } else if (eventType.endsWith('.lost') || (eventType.endsWith('.closed') && status === 'lost')) {
    if (prev !== 'lost') lossService.addHistory(record, 'Dispute lost', null, `${fmt(record.cost())} stays lost — write it off once you've decided not to chase it`);
  } else if (prev && prev !== status) {
    lossService.addHistory(record, 'Dispute updated', null, `${prev} → ${status}${d.phase ? ` (${d.phase})` : ''}`);
  }
  await record.save();
};

module.exports = { handleWebhook };
