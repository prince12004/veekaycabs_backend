// Every booking that still has money to collect, whatever stage it is in, with
// the booking total, what has been received and what is left. Feeds the
// Recovery Queue's "All Bookings" view. Same rules as Reports → Settlements:
// open bookings use balanceDue, closed bookings use the closing bill's
// settlementAmount, and anything written off in the Recovery Queue is taken off
// the pending amount. A booking that has a write-off stays in the list (pending
// may be Rs 0) so it can still be found; the totals only count what is pending.
const Booking = require('../models/Booking');
const TempoBooking = require('../models/TempoBooking');
const LossRecord = require('../models/LossRecord');

const STAGES = ['running', 'upcoming', 'completed', 'closed'];

const stageOf = (b) => {
  if (b.closingBill?.closedAt) return 'closed';
  if (b.status === 'active') return 'running';
  if (b.status === 'completed') return 'completed';
  return 'upcoming'; // pending / confirmed: trip not started yet
};

const writtenOffByBooking = async () => {
  const losses = await LossRecord.find({
    // `partially_recovered` = part paid back, the rest written off.
    status: { $in: ['written_off', 'partially_recovered'] }, 'writeOff.amount': { $gt: 0 },
    $or: [{ bookingId: { $ne: null } }, { tempoBookingId: { $ne: null } }],
  }).select('bookingId tempoBookingId writeOff.amount').lean();
  const map = new Map();
  losses.forEach((l) => {
    const key = String(l.bookingId || l.tempoBookingId);
    map.set(key, (map.get(key) || 0) + (l.writeOff?.amount || 0));
  });
  return map;
};

const rowOf = (b, kind, cut) => {
  const closed = !!b.closingBill?.closedAt;
  const settlement = b.closingBill?.settlementAmount || 0;
  const due = closed ? settlement : (b.balanceDue || 0);
  if (due <= 0) return null;
  const pending = due - Math.min(due, cut(b._id, due));
  // Fully written off: keep the row (pending 0) so the booking does not vanish.
  if (pending <= 0 && due - pending <= 0) return null;
  // Closed bills: the final bill is the real total, and what was received is what the bill covered.
  const total = closed ? (b.closingBill.totalCharges ?? b.totalAmount ?? 0) : (b.totalAmount || 0);
  const received = closed ? Math.max(0, total - settlement) : (b.amountPaid || 0);
  const car = kind === 'tempo' ? b.tempoId : b.carId;
  return {
    bookingId: b._id,
    bookingCode: b.bookingId,
    kind,
    stage: stageOf(b),
    status: b.status,
    customer: b.userId?.name || 'Unknown',
    mobile: b.userId?.mobile || '',
    userId: b.userId?._id || null,
    car: car?.name || '',
    regNo: car?.registrationNo || '',
    bookedBy: kind === 'tempo' ? '' : (b.bookedBy || ''),
    startTime: b.startTime || null,
    endTime: b.endTime || null,
    total,
    received,
    pending,
    writtenOff: due - pending,
  };
};

// → { rows (largest pending first), byStage: { stage: { count, amount } }, total, count, writtenOff }
const getBookingPending = async () => {
  const live = { isDeleted: { $ne: true }, status: { $ne: 'cancelled' } };
  const [cars, tempos, offs] = await Promise.all([
    Booking.find(live)
      .select('bookingId userId carId status startTime endTime totalAmount amountPaid balanceDue closingBill bookedBy')
      .populate('userId', 'name mobile').populate('carId', 'name registrationNo').lean(),
    TempoBooking.find(live)
      .select('bookingId userId tempoId status startTime endTime totalAmount amountPaid balanceDue closingBill')
      .populate('userId', 'name mobile').populate('tempoId', 'name registrationNo').lean(),
    writtenOffByBooking(),
  ]);
  const cut = (id) => offs.get(String(id)) || 0;
  const rows = [];
  cars.forEach((b) => { const r = rowOf(b, 'car', cut); if (r) rows.push(r); });
  tempos.forEach((b) => { const r = rowOf(b, 'tempo', cut); if (r) rows.push(r); });
  rows.sort((a, b) => b.pending - a.pending);

  // byStage counts every listed booking (so a chip's number matches its list);
  // `amount` and the totals below are what is still to collect.
  const byStage = Object.fromEntries(STAGES.map((s) => [s, { count: 0, amount: 0 }]));
  let total = 0;
  rows.forEach((r) => { byStage[r.stage].count += 1; byStage[r.stage].amount += r.pending; total += r.pending; });
  const open = rows.filter((r) => r.pending > 0);
  const customers = new Set(open.map((r) => String(r.userId || r.mobile))).size;
  return { rows, byStage, total, count: open.length, listCount: rows.length, customers };
};

module.exports = { getBookingPending, STAGES };
