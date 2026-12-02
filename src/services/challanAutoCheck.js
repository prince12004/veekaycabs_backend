const Car = require('../models/Car');
const TempoTraveller = require('../models/TempoTraveller');
const { isQuickEkycConfigured, checkChallan } = require('./quickekyc');
const lossService = require('./lossService');

// Re-runs the QuickEKYC challan check for fleet cars whose last check is
// older than CHALLAN_AUTO_CHECK_DAYS (default 7; 0 turns this off), so
// e-challans that arrive weeks after a trip reach the Loss Register without
// anyone clicking "Check Challan". Every check is a paid QuickEKYC call, so
// the interval is the cost knob: ~(active cars × 30 / days) calls a month.

const DAY = 24 * 60 * 60 * 1000;
const MAX_PER_RUN = 200;
const PAUSE_MS = 1500; // be gentle with the QuickEKYC API

const intervalDays = () => {
  const raw = process.env.CHALLAN_AUTO_CHECK_DAYS;
  if (raw === undefined || raw === '') return 7;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let running = false;

const run = async () => {
  const days = intervalDays();
  if (!days) return { skipped: 'disabled (CHALLAN_AUTO_CHECK_DAYS=0)' };
  if (!isQuickEkycConfigured()) return { skipped: 'QuickEKYC not configured' };
  if (running) return { skipped: 'already running' };
  running = true;
  // Required lazily: the controller module pulls in Express-side code.
  const { normalizeChallanResult } = require('../controllers/admin/adminVehicleVerificationController');
  const totals = { checked: 0, failed: 0, created: 0, linked: 0 };
  try {
    const due = new Date(Date.now() - days * DAY);
    const stale = { isDeleted: { $ne: true }, isActive: true, $or: [{ 'challanCheck.analyzedAt': null }, { 'challanCheck.analyzedAt': { $lte: due } }] };
    const cars = await Car.find(stale).sort({ 'challanCheck.analyzedAt': 1 }).limit(MAX_PER_RUN); // never-checked / oldest first
    const tempos = await TempoTraveller.find(stale).sort({ 'challanCheck.analyzedAt': 1 }).limit(MAX_PER_RUN);
    const queue = [...cars.map((v) => ({ v, kind: 'car' })), ...tempos.map((v) => ({ v, kind: 'tempo' }))].slice(0, MAX_PER_RUN);

    for (const { v: car, kind } of queue) {
      try {
        const result = await checkChallan(car.registrationNo);
        if (!result.success) {
          car.challanCheck = { status: 'failed', error: result.error || 'Challan check failed', analyzedAt: new Date() };
          await car.save();
          totals.failed += 1;
        } else {
          const normalized = normalizeChallanResult(result.data);
          car.challanCheck = normalized;
          await car.save();
          const c = await lossService.processChallanCheck(car, normalized, null, kind);
          totals.checked += 1;
          totals.created += c.created;
          totals.linked += c.linked;
        }
      } catch (err) {
        totals.failed += 1;
        console.error(`[ChallanAutoCheck] ${car.registrationNo}:`, err.message);
      }
      await sleep(PAUSE_MS);
    }
    return totals;
  } finally {
    running = false;
  }
};

module.exports = { run, intervalDays };
