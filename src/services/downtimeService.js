const CarDowntime = require('../models/CarDowntime');
const Car = require('../models/Car');
const TempoTraveller = require('../models/TempoTraveller');
const Booking = require('../models/Booking');
const TempoBooking = require('../models/TempoBooking');

// Downtime = days a vehicle is off the road: a car that's deactivated, or a
// Tempo Traveller that's hidden from the site. Valued at what the vehicle
// actually earns on an average day, NOT its list price: regularPrice is an
// hourly rate and no car is rented 24h a day, so price × days would wildly
// overstate the loss.

const DAY = 24 * 60 * 60 * 1000;
const EARNINGS_WINDOW_DAYS = 90;

const keyOf = (kind, id) => (kind === 'tempo' ? { vehicleType: 'tempo', tempoId: id } : { vehicleType: { $ne: 'tempo' }, carId: id });

// Called when an admin deactivates a car / hides a Tempo (now or scheduled).
const openDowntime = async (id, { from, plannedTo, reason }, admin, kind = 'car') => {
  try {
    const now = new Date();
    const match = keyOf(kind, id);
    // A scheduled period that never started is simply replaced.
    await CarDowntime.deleteMany({ ...match, to: null, from: { $gt: now } });
    const current = await CarDowntime.findOne({ ...match, to: null }).sort({ from: -1 });
    if (current) {
      // Already off the road — just record the new plan/reason.
      current.plannedTo = plannedTo || undefined;
      if (reason) current.reason = reason;
      await current.save();
      return current;
    }
    return await CarDowntime.create({
      vehicleType: kind === 'tempo' ? 'tempo' : 'car',
      ...(kind === 'tempo' ? { tempoId: id } : { carId: id }),
      from: from || now, plannedTo: plannedTo || undefined, reason, createdBy: admin?._id,
    });
  } catch (err) {
    console.error('downtimeService.openDowntime error:', err);
    return null;
  }
};

// Called when a vehicle becomes active again (admin toggle or the schedule cron).
const closeDowntime = async (id, when = new Date(), byName = 'System', kind = 'car') => {
  try {
    const match = keyOf(kind, id);
    await CarDowntime.deleteMany({ ...match, to: null, from: { $gt: when } }); // never started
    await CarDowntime.updateMany({ ...match, to: null }, { $set: { to: when, closedBy: byName } });
  } catch (err) {
    console.error('downtimeService.closeDowntime error:', err);
  }
};

// Anything off the road right now without an open entry gets one: cars from
// their inactivePeriod; Tempos (which have no dates) from now — when they were
// hidden before this log existed isn't known, so it isn't guessed.
const syncOpenEntries = async () => {
  try {
    const cars = await Car.find({ isDeleted: { $ne: true }, 'inactivePeriod.from': { $ne: null } })
      .select('inactivePeriod isActive').lean();
    for (const car of cars) {
      const open = await CarDowntime.exists({ ...keyOf('car', car._id), to: null });
      if (!open) {
        await CarDowntime.create({
          carId: car._id,
          from: car.inactivePeriod.from,
          plannedTo: car.inactivePeriod.to || undefined,
          reason: car.inactivePeriod.reason,
        });
      }
    }
    const hidden = await TempoTraveller.find({ isDeleted: { $ne: true }, isActive: false }).select('_id').lean();
    for (const t of hidden) {
      const open = await CarDowntime.exists({ ...keyOf('tempo', t._id), to: null });
      if (!open) {
        await CarDowntime.create({ vehicleType: 'tempo', tempoId: t._id, from: new Date(), reason: 'Hidden from the website' });
      }
    }
  } catch (err) {
    console.error('downtimeService.syncOpenEntries error:', err);
  }
};

// Average rupees per day earned in the EARNINGS_WINDOW_DAYS before `before`,
// from the rental fare of bookings that started in that window.
const earningsPerDay = async (match, before, kind = 'car') => {
  const start = new Date(before.getTime() - EARNINGS_WINDOW_DAYS * DAY);
  const Model = kind === 'tempo' ? TempoBooking : Booking;
  const fare = kind === 'tempo'
    ? { $ifNull: ['$baseFare', 0] }
    : { $subtract: [{ $ifNull: ['$bookingFare', 0] }, { $ifNull: ['$discount', 0] }] };
  const agg = await Model.aggregate([
    {
      $match: {
        ...match,
        isDeleted: { $ne: true },
        status: { $in: ['confirmed', 'active', 'completed'] },
        startTime: { $gte: start, $lt: before },
      },
    },
    { $group: { _id: null, fare: { $sum: fare } } },
  ]);
  return (agg[0]?.fare || 0) / EARNINGS_WINDOW_DAYS;
};

// Downtime overlapping [from, to], valued per entry. Returns per-vehicle
// totals and the entries themselves. `car` on each row is the vehicle (a car
// or a Tempo — see `vehicleType`).
const report = async ({ from, to }) => {
  await syncOpenEntries();
  const now = new Date();
  const rangeStart = from || new Date(0);
  const rangeEnd = to && to < now ? to : now;

  const entries = await CarDowntime.find({
    from: { $lte: rangeEnd },
    $or: [{ to: null }, { to: { $gte: rangeStart } }],
  })
    .populate('carId', 'name registrationNo isDeleted')
    .populate('tempoId', 'name registrationNo isDeleted')
    .sort({ from: -1 })
    .lean();

  const [activeCars, activeTempos] = await Promise.all([
    Car.countDocuments({ isDeleted: { $ne: true } }),
    TempoTraveller.countDocuments({ isDeleted: { $ne: true } }),
  ]);
  const fleetRateCache = new Map();
  const fleetRate = async (at, kind) => {
    const key = `${kind}:${at.toISOString().slice(0, 7)}`;
    if (!fleetRateCache.has(key)) {
      fleetRateCache.set(key, (await earningsPerDay({}, at, kind)) / Math.max(1, kind === 'tempo' ? activeTempos : activeCars));
    }
    return fleetRateCache.get(key);
  };

  const rows = [];
  for (const e of entries) {
    const kind = e.vehicleType === 'tempo' ? 'tempo' : 'car';
    const v = kind === 'tempo' ? e.tempoId : e.carId;
    if (!v) continue;
    const start = new Date(Math.max(new Date(e.from).getTime(), rangeStart.getTime()));
    const end = new Date(Math.min((e.to ? new Date(e.to) : now).getTime(), rangeEnd.getTime()));
    const days = Math.max(0, (end - start) / DAY);
    if (days <= 0) continue;

    const match = kind === 'tempo' ? { tempoId: v._id } : { carId: v._id };
    let rate = await earningsPerDay(match, new Date(e.from), kind);
    let basis = kind === 'tempo' ? 'vehicle' : 'car';
    if (!rate) { rate = await fleetRate(new Date(e.from), kind); basis = 'fleet'; }

    rows.push({
      _id: e._id,
      vehicleType: kind,
      car: { _id: v._id, name: v.name, registrationNo: v.registrationNo },
      from: e.from,
      to: e.to || null,
      plannedTo: e.plannedTo || null,
      ongoing: !e.to,
      reason: e.reason || '',
      days: Math.round(days * 10) / 10,
      ratePerDay: Math.round(rate),
      basis,
      lostIncome: Math.round(days * rate),
    });
  }

  const byMap = new Map();
  for (const r of rows) {
    const k = `${r.vehicleType}:${r.car._id}`;
    const c = byMap.get(k) || { vehicleType: r.vehicleType, car: r.car, days: 0, lostIncome: 0, periods: 0 };
    c.days += r.days; c.lostIncome += r.lostIncome; c.periods += 1;
    byMap.set(k, c);
  }
  const byCar = [...byMap.values()]
    .map((c) => ({ ...c, days: Math.round(c.days * 10) / 10 }))
    .sort((a, b) => b.lostIncome - a.lostIncome);

  return {
    totals: {
      days: Math.round(rows.reduce((s, r) => s + r.days, 0) * 10) / 10,
      lostIncome: rows.reduce((s, r) => s + r.lostIncome, 0),
      carsOffRoadNow: rows.filter((r) => r.ongoing).length,
    },
    byCar,
    entries: rows,
    method: `Lost income per day = the vehicle's average daily rental earnings in the ${EARNINGS_WINDOW_DAYS} days before it went off the road (fleet average per vehicle when it has no bookings in that window). A Tempo Traveller counts as off the road while it's hidden from the website.`,
  };
};

module.exports = { openDowntime, closeDowntime, syncOpenEntries, report, earningsPerDay };
