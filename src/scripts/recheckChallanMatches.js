/**
 * Re-reads the challan times of challan-check loss records as Indian time and
 * re-matches them to bookings. Only records nobody has confirmed, with nothing
 * recovered or written off, are touched.
 *
 * Usage:  node src/scripts/recheckChallanMatches.js           (preview, writes nothing)
 *         node src/scripts/recheckChallanMatches.js --apply   (take a backup first)
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Car = require('../models/Car');
const TempoTraveller = require('../models/TempoTraveller');
const LossRecord = require('../models/LossRecord');
const lossService = require('../services/lossService');
const { parseChallanTime } = require('../utils/challanTime');

const ist = (d) => new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

(async () => {
  const apply = process.argv.includes('--apply');
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(apply ? 'APPLYING changes\n' : 'PREVIEW (nothing is written)\n');
  // Includes records filed as company liability for lack of a booking — the
  // corrected time may find one.
  const all = await LossRecord.find({ source: 'challan_check', isDeleted: { $ne: true }, 'challan.matchVerifiedAt': null, 'history.action': { $ne: 'Customer match rejected' }, recoveredTotal: 0, 'writeOff.amount': { $not: { $gt: 0 } } });
  const totals = { checked: 0, noRawData: 0, timeChanged: 0, customerChanged: 0 };
  const cache = new Map();
  for (const r of all) {
    const tempo = r.vehicleType === 'tempo';
    const id = String(tempo ? r.tempoId : r.carId);
    if (!cache.has(id)) {
      const v = await (tempo ? TempoTraveller : Car).findById(id).select('registrationNo challanCheck.raw').lean();
      cache.set(id, v);
    }
    const vehicle = cache.get(id);
    const raw = (vehicle?.challanCheck?.raw?.challan_data || []).find((c) => String(c.challan_no || '').trim() === r.challan?.challanNumber);
    if (!raw) { totals.noRawData += 1; continue; }
    totals.checked += 1;
    const { date, timeKnown } = parseChallanTime(raw.challan_time);
    if (!date) continue;
    const booking = tempo ? await lossService.findTempoBookingAt(vehicle._id, date) : await lossService.findBookingAt(vehicle._id, date);
    const oldBooking = String((tempo ? r.tempoBookingId : r.bookingId) || '');
    const newBooking = String(booking?._id || '');
    const timeChanged = Math.abs(new Date(r.challan.challanDate) - date) > 60000;
    const customerChanged = oldBooking !== newBooking;
    if (timeChanged) totals.timeChanged += 1;
    if (customerChanged) {
      totals.customerChanged += 1;
      console.log(`${r.lossId}  ${vehicle.registrationNo}  raw "${raw.challan_time}" → ${ist(date)} IST : ${booking ? 'moves to another booking' : 'no booking → company liability'}`);
    }
    if (apply && (timeChanged || customerChanged || r.challan.timeKnown === undefined)) {
      r.set('challan.challanDate', date);
      r.set('challan.timeKnown', timeKnown);
      r.incidentDate = date;
      if (customerChanged) {
        r.set(tempo ? 'tempoBookingId' : 'bookingId', booking?._id);
        r.userId = booking?.userId;
        r.companyLiability = !booking;
        lossService.addHistory(r, 'Challan re-matched', null, `Time re-read as IST (${ist(date)}); ${booking ? 'matched to a different booking' : 'no booking covers it'}`);
      }
      await r.save();
    }
  }
  console.log(`\nRecords checked: ${totals.checked} · without raw data: ${totals.noRawData}`);
  console.log(`Challan time differs: ${totals.timeChanged} · booking/customer differs: ${totals.customerChanged}`);
  if (!apply) console.log('\nNothing was written. Re-run with --apply to save these corrections.');
  await mongoose.disconnect();
})().catch(async (err) => { console.error(err); await mongoose.disconnect(); process.exit(1); });
