/**
 * Creates Loss Register records for history that predates the Loss
 * Management module:
 *   1. bookings already closed with damage / challan / fine charges
 *   2. unpaid challans already stored on each fleet car's last challan check
 *   3. closed car and Tempo bookings whose balance is still unpaid after the
 *      grace period (UNPAID_DUES_AFTER_DAYS, default 15) → "Unpaid Dues"
 *
 * Safe to re-run: the same service the live hooks use is idempotent (one
 * record per closing-bill line, one per challan number).
 *
 * Usage:  node src/scripts/backfillLosses.js                    (preview, last 12 months)
 *         node src/scripts/backfillLosses.js --months 6         (preview, last 6 months)
 *         node src/scripts/backfillLosses.js --months 12 --apply (writes)
 *
 * Take a database backup before running with --apply.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const Car = require('../models/Car');
const LossRecord = require('../models/LossRecord');
const TempoBooking = require('../models/TempoBooking');
const lossService = require('../services/lossService');

const LINES = ['damageCharges', 'allStateChallan', 'overspeedingFine'];

(async () => {
  const apply = process.argv.includes('--apply');
  const mIdx = process.argv.indexOf('--months');
  const months = mIdx > -1 ? Number(process.argv[mIdx + 1]) : 12;
  if (!Number.isFinite(months) || months <= 0) {
    console.error('--months must be a positive number');
    process.exit(1);
  }
  const since = new Date();
  since.setMonth(since.getMonth() - months);

  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`${apply ? 'APPLYING' : 'PREVIEW (no writes)'} — closed since ${since.toISOString().slice(0, 10)}\n`);

  // 1. Closed bookings with loss lines
  const bookings = await Booking.find({
    isDeleted: { $ne: true },
    'closingBill.closedAt': { $gte: since },
    $or: LINES.map((k) => ({ [`closingBill.${k}`]: { $gt: 0 } })),
  }).sort({ 'closingBill.closedAt': 1 });

  let bookingLines = 0;
  let bookingTotal = 0;
  for (const b of bookings) {
    const have = await LossRecord.find({ bookingId: b._id, isDeleted: { $ne: true } }).select('sourceKey').lean();
    const missing = LINES.filter((k) => (b.closingBill[k] || 0) > 0 && !have.some((r) => r.sourceKey === k));
    if (!missing.length) continue;
    const amount = missing.reduce((s, k) => s + b.closingBill[k], 0);
    bookingLines += missing.length;
    bookingTotal += amount;
    console.log(`  booking ${b.bookingId}: ${missing.join(', ')} — Rs. ${amount.toLocaleString('en-IN')}`);
    if (apply) await lossService.syncFromClosingBill(b, null);
  }
  console.log(`\nClosing-bill lines: ${bookingLines} (Rs. ${bookingTotal.toLocaleString('en-IN')}) across ${bookings.length} closed bookings checked\n`);

  // 2. Unpaid challans already fetched for fleet cars
  const cars = await Car.find({ isDeleted: { $ne: true }, 'challanCheck.challans.0': { $exists: true } }).select('registrationNo cityId challanCheck');
  let challanCount = 0;
  let challanTotal = 0;
  for (const car of cars) {
    const pending = (car.challanCheck.challans || []).filter((c) =>
      c.challanNumber && (c.status || '').toLowerCase() === 'pending' && c.challanDate && new Date(c.challanDate) >= since);
    const fresh = [];
    for (const c of pending) {
      if (!(await LossRecord.exists({ 'challan.challanNumber': c.challanNumber }))) fresh.push(c);
    }
    if (!fresh.length) continue;
    challanCount += fresh.length;
    challanTotal += fresh.reduce((s, c) => s + (c.amount || 0), 0);
    console.log(`  car ${car.registrationNo}: ${fresh.length} unpaid challan(s)`);
    if (apply) {
      const counts = await lossService.processChallanCheck(car, { challans: fresh }, null);
      console.log(`    → created ${counts.created}, linked ${counts.linked}, skipped ${counts.skipped}`);
    }
  }
  console.log(`\nUnpaid challans: ${challanCount} (Rs. ${challanTotal.toLocaleString('en-IN')}) across ${cars.length} cars checked`);

  // 3. Unpaid closing-bill balances (anything beyond the damage/challan lines)
  const days = lossService.unpaidDuesAfterDays();
  if (days === null) {
    console.log('\nUnpaid dues: skipped (UNPAID_DUES_AFTER_DAYS=off)');
  } else {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    let duesCount = 0;
    let duesTotal = 0;
    for (const [Model, field, sync, label] of [
      [Booking, 'bookingId', lossService.syncFromClosingBill, 'car'],
      [TempoBooking, 'tempoBookingId', lossService.syncFromTempoClosingBill, 'tempo'],
    ]) {
      const have = await LossRecord.distinct(field, { sourceKey: 'unpaidDues', isDeleted: { $ne: true } });
      const rows = await Model.find({
        isDeleted: { $ne: true },
        _id: { $nin: have },
        'closingBill.settlementAmount': { $gt: 0 },
        'closingBill.closedAt': { $gte: since, $lte: cutoff },
      }).sort({ 'closingBill.closedAt': 1 });
      for (const b of rows) {
        const cb = b.closingBill;
        const lossLines = ['damageCharges', 'allStateChallan', 'overspeedingFine'].reduce((t, k) => t + (cb[k] || 0), 0);
        const owed = Math.max(0, cb.settlementAmount - lossLines);
        if (owed <= 0) continue;
        duesCount += 1;
        duesTotal += owed;
        console.log(`  ${label} booking ${b.bookingId}: Rs. ${owed.toLocaleString('en-IN')} unpaid since ${cb.closedAt.toISOString().slice(0, 10)}`);
        if (apply) await sync(b, null);
      }
    }
    console.log(`\nUnpaid dues (older than ${days} days): ${duesCount} bookings (Rs. ${duesTotal.toLocaleString('en-IN')})`);
  }

  if (!apply) console.log('\nNothing was written. Re-run with --apply to create these records.');
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
