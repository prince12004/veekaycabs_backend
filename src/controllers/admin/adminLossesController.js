const mongoose = require('mongoose');
const LossRecord = require('../../models/LossRecord');
const Booking = require('../../models/Booking');
const Car = require('../../models/Car');
const User = require('../../models/User');
const MaintenanceLog = require('../../models/MaintenanceLog');
const TempoTraveller = require('../../models/TempoTraveller');
const TempoBooking = require('../../models/TempoBooking');
const lossService = require('../../services/lossService');
const { getBookingPending, STAGES } = require('../../services/bookingPendingService');
const { getFileUrl } = require('../../middleware/upload');
const { startOfDay, endOfDay } = require('../../utils/dateRange');
const { UNASSIGNED, buildBookedByCondition } = require('../../utils/bookedBy');

const { LOSS_TYPES, LOSS_STATUSES, RECOVERY_SOURCES, RECOVERY_MODES } = LossRecord;
const isId = (v) => mongoose.isValidObjectId(v);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fmt = (n) => `Rs. ${Math.round(n || 0).toLocaleString('en-IN')}`;

// Parses an optional rupee amount from a form/JSON field. Returns
// { value } (undefined when blank) or { error }.
const money = (v, label) => {
  if (v === undefined || v === null || v === '') return { value: undefined };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return { error: `${label} must be 0 or more` };
  return { value: Math.round(n) };
};

const POPULATE = [
  { path: 'carId', select: 'name registrationNo' },
  { path: 'tempoId', select: 'name registrationNo' },
  { path: 'userId', select: 'name mobile email isBlocked' },
  { path: 'bookingId', select: 'bookingId startTime endTime status bookedBy' },
  { path: 'tempoBookingId', select: 'bookingId startTime endTime status' },
  { path: 'cityId', select: 'name' },
];

// Who made each record's booking ("Booked By"), and whether they can be
// messaged: their team record needs a mobile. Added to rows as `bookedBy`.
const attachBookedBy = async (rows) => {
  const names = [...new Set(rows.map((r) => String(r.bookingId?.bookedBy || '').trim()).filter(Boolean))];
  if (!names.length) return rows;
  const TeamMember = require('../../models/TeamMember');
  const { buildMemberIndex, normalizeName } = require('../../utils/bookedBy');
  const index = buildMemberIndex(await TeamMember.find({ isDeleted: { $ne: true } }).lean());
  rows.forEach((r) => {
    const name = String(r.bookingId?.bookedBy || '').trim();
    if (!name) return;
    const member = index.get(normalizeName(name));
    r.bookedBy = { name: member?.name || name, onTeam: !!member, mobile: member?.mobile || '' };
  });
  return rows;
};

// Shared filter builder for list / export / summary.
const buildFilter = async (q) => {
  const filter = { isDeleted: { $ne: true } };
  if (q.type && LOSS_TYPES.includes(q.type)) filter.type = q.type;
  if (q.status) {
    const statuses = String(q.status).split(',').filter((s) => LOSS_STATUSES.includes(s));
    if (statuses.length) filter.status = { $in: statuses };
  }
  // Any money got back, fully or partly (the "Recovered" tile).
  if (q.hasRecovery === 'true') filter.recoveredTotal = { $gt: 0 };
  if (q.source) filter.source = q.source;
  if (q.vehicleType === 'car' || q.vehicleType === 'tempo') {
    filter.vehicleType = q.vehicleType === 'car' ? { $ne: 'tempo' } : 'tempo'; // old records have no vehicleType
  }
  if (q.carId && isId(q.carId)) filter.carId = new mongoose.Types.ObjectId(q.carId);
  if (q.tempoId && isId(q.tempoId)) filter.tempoId = new mongoose.Types.ObjectId(q.tempoId);
  if (q.tempoBookingId && isId(q.tempoBookingId)) filter.tempoBookingId = new mongoose.Types.ObjectId(q.tempoBookingId);
  if (q.userId && isId(q.userId)) filter.userId = new mongoose.Types.ObjectId(q.userId);
  if (q.bookingId && isId(q.bookingId)) filter.bookingId = new mongoose.Types.ObjectId(q.bookingId);
  if (q.cityId && isId(q.cityId)) filter.cityId = new mongoose.Types.ObjectId(q.cityId);
  if (q.companyLiability === 'true') filter.companyLiability = true;
  if (q.from || q.to) {
    filter.incidentDate = {};
    if (q.from) filter.incidentDate.$gte = startOfDay(q.from);
    if (q.to) filter.incidentDate.$lte = endOfDay(q.to);
  }
  if (q.search && String(q.search).trim()) {
    const rx = new RegExp(escapeRegex(String(q.search).trim()), 'i');
    const [cars, users, bookings, tempos, tempoBookings] = await Promise.all([
      Car.find({ $or: [{ name: rx }, { registrationNo: rx }] }).select('_id').limit(200).lean(),
      User.find({ $or: [{ name: rx }, { mobile: rx }] }).select('_id').limit(200).lean(),
      // Booking ID, or the team member the booking was made under ("Booked By").
      Booking.find({ $or: [{ bookingId: rx }, { bookedBy: rx }] }).select('_id').limit(200).lean(),
      TempoTraveller.find({ $or: [{ name: rx }, { registrationNo: rx }] }).select('_id').limit(200).lean(),
      TempoBooking.find({ bookingId: rx }).select('_id').limit(200).lean(),
    ]);
    filter.$or = [
      { lossId: rx },
      { description: rx },
      { 'challan.challanNumber': rx },
      { carId: { $in: cars.map((c) => c._id) } },
      { userId: { $in: users.map((u) => u._id) } },
      { bookingId: { $in: bookings.map((b) => b._id) } },
      { tempoId: { $in: tempos.map((t) => t._id) } },
      { tempoBookingId: { $in: tempoBookings.map((b) => b._id) } },
    ];
  }
  return filter;
};

const COST_EXPR = { $ifNull: ['$actualCost', '$estimatedCost'] };

// ─── GET /api/admin/losses ───────────────────────────────────────────────────
const list = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = await buildFilter(req.query);
    // The tiles pick which rows are listed, so their own figures ignore that
    // choice; otherwise every number changes as soon as one is clicked.
    const { status, recoveredTotal, ...tileFilter } = filter;

    const [total, rows, totalsAgg] = await Promise.all([
      LossRecord.countDocuments(filter),
      LossRecord.find(filter)
        .select('-history -recoveries.screenshotUrl')
        .populate(POPULATE)
        .sort({ incidentDate: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      LossRecord.aggregate([
        { $match: tileFilter },
        {
          $group: {
            _id: null,
            cost: { $sum: COST_EXPR },
            recovered: { $sum: '$recoveredTotal' },
            netLoss: { $sum: '$netLoss' },
            outstanding: { $sum: '$outstanding' },
          },
        },
      ]),
    ]);

    const t = totalsAgg[0] || {};
    return res.json({
      success: true,
      data: rows,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      totals: { cost: t.cost || 0, recovered: t.recovered || 0, netLoss: t.netLoss || 0, outstanding: t.outstanding || 0 },
    });
  } catch (error) {
    console.error('admin losses list error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load loss records' });
  }
};

// ─── GET /api/admin/losses/summary ───────────────────────────────────────────
const summary = async (req, res) => {
  try {
    const filter = await buildFilter(req.query);
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;

    const [totalsAgg, byType, byCar, byCity, topCustomers, ageing, monthly, statusAgg] = await Promise.all([
      LossRecord.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            cost: { $sum: COST_EXPR },
            recovered: { $sum: '$recoveredTotal' },
            writtenOff: { $sum: { $ifNull: ['$writeOff.amount', 0] } },
            netLoss: { $sum: '$netLoss' },
            outstanding: { $sum: '$outstanding' },
          },
        },
      ]),
      LossRecord.aggregate([
        { $match: filter },
        { $group: { _id: '$type', count: { $sum: 1 }, cost: { $sum: COST_EXPR }, recovered: { $sum: '$recoveredTotal' }, netLoss: { $sum: '$netLoss' } } },
        { $sort: { cost: -1 } },
      ]),
      LossRecord.aggregate([
        { $match: filter },
        // Per vehicle — a car or a Tempo Traveller.
        { $group: { _id: { car: '$carId', tempo: '$tempoId' }, count: { $sum: 1 }, cost: { $sum: COST_EXPR }, netLoss: { $sum: '$netLoss' }, outstanding: { $sum: '$outstanding' } } },
        { $sort: { netLoss: -1, cost: -1 } },
        { $limit: 10 },
        { $lookup: { from: 'cars', localField: '_id.car', foreignField: '_id', as: 'car' } },
        { $lookup: { from: TempoTraveller.collection.name, localField: '_id.tempo', foreignField: '_id', as: 'tempo' } },
        {
          $project: {
            _id: { $ifNull: ['$_id.car', '$_id.tempo'] },
            carId: '$_id.car',
            tempoId: '$_id.tempo',
            vehicleType: { $cond: [{ $ifNull: ['$_id.tempo', false] }, 'tempo', 'car'] },
            count: 1, cost: 1, netLoss: 1, outstanding: 1,
            name: { $ifNull: [{ $first: '$car.name' }, { $first: '$tempo.name' }] },
            registrationNo: { $ifNull: [{ $first: '$car.registrationNo' }, { $first: '$tempo.registrationNo' }] },
          },
        },
      ]),
      LossRecord.aggregate([
        { $match: filter },
        { $group: { _id: '$cityId', count: { $sum: 1 }, cost: { $sum: COST_EXPR }, netLoss: { $sum: '$netLoss' } } },
        { $sort: { cost: -1 } },
        { $lookup: { from: 'cities', localField: '_id', foreignField: '_id', as: 'city' } },
        { $project: { count: 1, cost: 1, netLoss: 1, name: { $first: '$city.name' } } },
      ]),
      LossRecord.aggregate([
        { $match: { ...filter, userId: { $ne: null }, outstanding: { $gt: 0 } } },
        { $group: { _id: '$userId', count: { $sum: 1 }, outstanding: { $sum: '$outstanding' }, cost: { $sum: COST_EXPR } } },
        { $sort: { outstanding: -1 } },
        { $limit: 10 },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
        { $project: { count: 1, outstanding: 1, cost: 1, name: { $first: '$user.name' }, mobile: { $first: '$user.mobile' }, isBlocked: { $first: '$user.isBlocked' } } },
      ]),
      LossRecord.aggregate([
        { $match: { ...filter, outstanding: { $gt: 0 } } },
        {
          $group: {
            _id: {
              $switch: {
                branches: [
                  { case: { $gte: ['$incidentDate', new Date(now - 30 * day)] }, then: '0-30' },
                  { case: { $gte: ['$incidentDate', new Date(now - 60 * day)] }, then: '31-60' },
                ],
                default: '60+',
              },
            },
            count: { $sum: 1 },
            outstanding: { $sum: '$outstanding' },
          },
        },
      ]),
      LossRecord.aggregate([
        { $match: filter },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m', date: '$incidentDate', timezone: '+05:30' } },
            cost: { $sum: COST_EXPR },
            recovered: { $sum: '$recoveredTotal' },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      LossRecord.aggregate([{ $match: filter }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);

    const t = totalsAgg[0] || {};
    const ageingMap = Object.fromEntries(ageing.map((a) => [a._id, a]));
    return res.json({
      success: true,
      data: {
        totals: {
          count: t.count || 0,
          cost: t.cost || 0,
          recovered: t.recovered || 0,
          writtenOff: t.writtenOff || 0,
          netLoss: t.netLoss || 0,
          outstanding: t.outstanding || 0,
          recoveryRate: t.cost ? Math.round(((t.recovered || 0) / t.cost) * 1000) / 10 : 0,
        },
        statusCounts: Object.fromEntries(LOSS_STATUSES.map((s) => [s, statusAgg.find((a) => a._id === s)?.count || 0])),
        byType: byType.map((r) => ({ type: r._id, count: r.count, cost: r.cost, recovered: r.recovered, netLoss: r.netLoss })),
        byCar,
        byCity: byCity.map((r) => ({ cityId: r._id, name: r.name || 'Unassigned', count: r.count, cost: r.cost, netLoss: r.netLoss })),
        topCustomers,
        ageing: ['0-30', '31-60', '60+'].map((k) => ({ bucket: k, count: ageingMap[k]?.count || 0, outstanding: ageingMap[k]?.outstanding || 0 })),
        monthly: monthly.map((m) => ({ month: m._id, cost: m.cost, recovered: m.recovered, count: m.count })),
      },
    });
  } catch (error) {
    console.error('admin losses summary error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load loss summary' });
  }
};

// ─── GET /api/admin/losses/export ────────────────────────────────────────────
const csvCell = (v) => {
  const s = v === undefined || v === null ? '' : String(v);
  // Neutralise spreadsheet formulas, then quote.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

const exportCsv = async (req, res) => {
  try {
    const filter = await buildFilter(req.query);
    const rows = await LossRecord.find(filter).populate(POPULATE).sort({ incidentDate: -1 }).limit(10000).lean();
    const headers = ['Loss ID', 'Incident Date', 'Type', 'Status', 'Source', 'Car', 'Reg. No.', 'Booking', 'Customer', 'Mobile', 'City',
      'Challan No.', 'Description', 'Estimated Cost', 'Actual Cost', 'Customer Charged', 'Recovered', 'Written Off', 'Net Loss', 'Outstanding', 'Company Liability'];
    const lines = rows.map((r) => [
      r.lossId,
      r.incidentDate ? new Date(r.incidentDate).toISOString().slice(0, 10) : '',
      r.type, r.status, r.source,
      (r.carId || r.tempoId)?.name, (r.carId || r.tempoId)?.registrationNo,
      (r.bookingId || r.tempoBookingId)?.bookingId, r.userId?.name, r.userId?.mobile, r.cityId?.name,
      r.challan?.challanNumber, r.description,
      r.estimatedCost, r.actualCost ?? '', r.customerCharged, r.recoveredTotal, r.writeOff?.amount || 0, r.netLoss, r.outstanding,
      r.companyLiability ? 'Yes' : 'No',
    ].map(csvCell).join(','));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="loss-register-${Date.now()}.csv"`);
    return res.send([headers.map(csvCell).join(','), ...lines].join('\n'));
  } catch (error) {
    console.error('admin losses export error:', error);
    return res.status(500).json({ success: false, message: 'Failed to export loss records' });
  }
};

// ─── GET /api/admin/losses/recovery-queue ────────────────────────────────────
// Money a known customer still owes, oldest first.
// Age buckets (days since the incident), as on the dashboard's ageing card.
const QUEUE_AGES = { '0-30': [0, 30], '31-60': [31, 60], '60+': [61, null] };

// pending = still being chased, collected = fully paid back, lost = written off.
const QUEUE_VIEWS = {
  pending: { outstanding: { $gt: 0 }, status: { $in: ['open', 'recovering'] } },
  collected: { status: 'recovered' },
  lost: { status: { $in: ['written_off', 'partially_recovered'] }, 'writeOff.amount': { $gt: 0 } },
};
const QUEUE_AMOUNT = { pending: '$outstanding', collected: '$recoveredTotal', lost: '$writeOff.amount' };
const QUEUE_BASE = { isDeleted: { $ne: true }, userId: { $ne: null }, companyLiability: { $ne: true } };

const recoveryQueue = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const view = QUEUE_VIEWS[req.query.view] ? req.query.view : 'pending';
    const filter = { ...QUEUE_BASE, ...QUEUE_VIEWS[view] };
    if (req.query.type && LOSS_TYPES.includes(req.query.type)) filter.type = req.query.type;
    if (QUEUE_AGES[req.query.age]) {
      const [min, max] = QUEUE_AGES[req.query.age];
      const day = 24 * 60 * 60 * 1000;
      const now = Date.now();
      filter.incidentDate = {};
      if (min > 0) filter.incidentDate.$lte = new Date(now - min * day);
      if (max !== null) filter.incidentDate.$gt = new Date(now - (max + 1) * day);
    }
    // Same search as the Loss Register: loss ID, challan, customer, vehicle, booking.
    const { $or } = await buildFilter({ search: req.query.search });
    if ($or) filter.$or = $or;
    // Booked By: only items whose booking was made by this team member (their
    // name aliases included, same matching as the All Bookings filter).
    // "Not assigned" also keeps items that have no booking at all.
    const bookedBy = String(req.query.bookedBy || '').trim();
    if (bookedBy) {
      const cond = await buildBookedByCondition(bookedBy);
      const withBooking = await LossRecord.distinct('bookingId', { ...filter, bookingId: { $ne: null } });
      const matched = await Booking.distinct('_id', { _id: { $in: withBooking }, bookedBy: cond });
      const byBooking = { bookingId: { $in: matched } };
      filter.$and = [...(filter.$and || []), bookedBy === UNASSIGNED ? { $or: [byBooking, { bookingId: null }] } : byBooking];
    }
    const unverified = view === 'pending'
      ? await LossRecord.countDocuments({ ...filter, ...LossRecord.UNVERIFIED_MATCH, status: filter.status })
      : 0;
    if (view === 'pending') {
      if (req.query.verify === 'pending') filter.$and = [...(filter.$and || []), LossRecord.UNVERIFIED_MATCH];
      else if (req.query.verify === 'ready') filter.$nor = [LossRecord.UNVERIFIED_MATCH];
    }

    // One page of customers, the one with the oldest item first; each comes
    // with all of their matching items.
    const [grouped] = await LossRecord.aggregate([
      { $match: filter },
      {
        $group: {
          _id: '$userId',
          total: { $sum: QUEUE_AMOUNT[view] },
          items: { $sum: 1 },
          oldest: { $min: '$incidentDate' },
          // When the money came in, or when it was written off.
          last: view === 'collected' ? { $max: { $max: '$recoveries.date' } } : { $max: '$writeOff.at' },
        },
      },
      {
        $facet: {
          page: [{ $sort: view === 'pending' ? { oldest: 1, _id: 1 } : { last: -1, _id: 1 } }, { $skip: (page - 1) * limit }, { $limit: limit }],
          all: [{ $group: { _id: null, customers: { $sum: 1 }, items: { $sum: '$items' }, total: { $sum: '$total' } } }],
        },
      },
    ]);
    const all = grouped.all[0] || { customers: 0, items: 0, total: 0 };
    const records = await LossRecord.find({ ...filter, userId: { $in: grouped.page.map((g) => g._id) } })
      .select('lossId type source status companyLiability incidentDate description outstanding recoveredTotal estimatedCost actualCost customerCharged vehicleType carId tempoId userId bookingId tempoBookingId challan reminders writeOff recoveries.date recoveries.amount')
      .populate(POPULATE)
      .populate('writeOff.by', 'name')
      .sort({ incidentDate: 1, _id: 1 })
      .lean();
    await attachBookedBy(records);
    const rows = grouped.page.map((g) => {
      const items = records.filter((r) => String(r.userId?._id) === String(g._id));
      return { _id: g._id, customer: items[0]?.userId || null, total: g.total, oldest: g.oldest, last: g.last || null, items };
    });
    // `count` (customers), `itemCount` and `total` cover everything that
    // matches, not just this page.
    return res.json({ success: true, view, data: rows, count: all.customers, itemCount: all.items, total: all.total, unverified, page, pages: Math.max(1, Math.ceil(all.customers / limit)) });
  } catch (error) {
    console.error('admin losses recoveryQueue error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load recovery queue' });
  }
};

// ─── GET /api/admin/losses/recovery-summary ──────────────────────────────────
// The three tiles on top of the Recovery Queue. Always the whole picture —
// not narrowed by the search or filters on the list below.
const recoverySummary = async (req, res) => {
  try {
    const one = async (view) => {
      const [r] = await LossRecord.aggregate([
        { $match: { ...QUEUE_BASE, ...QUEUE_VIEWS[view] } },
        { $group: { _id: '$userId', amount: { $sum: QUEUE_AMOUNT[view] }, items: { $sum: 1 } } },
        { $group: { _id: null, customers: { $sum: 1 }, items: { $sum: '$items' }, amount: { $sum: '$amount' } } },
      ]);
      return { customers: r?.customers || 0, items: r?.items || 0, amount: r?.amount || 0 };
    };
    const [pending, collected, lost, all] = await Promise.all([one('pending'), one('collected'), one('lost'), getBookingPending()]);
    const bookings = { customers: all.customers, items: all.count, amount: all.total };
    return res.json({ success: true, data: { pending, collected, lost, bookings } });
  } catch (error) {
    console.error('admin losses recoverySummary error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load recovery summary' });
  }
};

// ─── GET /api/admin/losses/recovery-bookings?stage=&search= ──────────────────
// Every booking with money still to collect — running, upcoming, completed or
// closed — with its total, what was received and what is left.
const recoveryBookings = async (req, res) => {
  try {
    const all = await getBookingPending();
    const stage = STAGES.includes(req.query.stage) ? req.query.stage : '';
    const q = String(req.query.search || '').trim().toLowerCase();
    let rows = all.rows;
    if (stage) rows = rows.filter((r) => r.stage === stage);
    const bookedBy = String(req.query.bookedBy || '').trim();
    if (bookedBy) {
      const raw = new Set((await buildBookedByCondition(bookedBy)).$in.map((v) => v ?? ''));
      rows = rows.filter((r) => raw.has(r.bookedBy || ''));
    }
    if (q) {
      rows = rows.filter((r) => [r.customer, r.mobile, r.car, r.regNo, r.bookingCode, r.bookedBy].some((v) => String(v || '').toLowerCase().includes(q)));
    }
    const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    return res.json({
      success: true,
      data: {
        rows,
        byStage: all.byStage,
        totals: { count: all.listCount, pending: all.total },
        shown: { count: rows.length, total: sum('total'), received: sum('received'), pending: sum('pending') },
      },
    });
  } catch (error) {
    console.error('admin losses recoveryBookings error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load bookings pending collection' });
  }
};

const customerIds = (body) => Array.from(new Set((Array.isArray(body.userIds) ? body.userIds : []).map(String))).filter(isId);

// ─── POST /api/admin/losses/recovery/write-off ───────────────────────────────
// Marks everything a customer still owes as lost. Same effect as the write-off
// on a single loss, for many records at once. Challans nobody has matched to
// the customer yet are left alone.
const bulkWriteOff = async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 5) return res.status(400).json({ success: false, message: 'Give a reason for the write-off' });
    const ids = customerIds(req.body);
    if (!ids.length) return res.status(400).json({ success: false, message: 'Select at least one customer' });
    if (ids.length > 100) return res.status(400).json({ success: false, message: 'Select at most 100 customers at a time' });

    const filter = { ...QUEUE_BASE, ...QUEUE_VIEWS.pending, userId: { $in: ids } };
    const skippedUnverified = await LossRecord.countDocuments({ $and: [filter, LossRecord.UNVERIFIED_MATCH] });
    const records = await LossRecord.find({ ...filter, $nor: [LossRecord.UNVERIFIED_MATCH] });

    let amount = 0;
    let items = 0;
    let failed = 0;
    const customers = new Set();
    for (const record of records) {
      const owed = record.outstanding;
      try {
        record.writeOff = { amount: owed + (record.writeOff?.amount || 0), reason, by: req.admin._id, at: new Date() };
        lossService.addHistory(record, 'Written off', req.admin, `${fmt(owed)} marked lost from the Recovery Queue — ${reason}`);
        await record.save();
        amount += owed;
        items += 1;
        customers.add(String(record.userId));
      } catch (e) {
        failed += 1;
        console.error('bulk write-off failed for', record.lossId, e.message);
      }
    }
    return res.json({ success: true, data: { customers: customers.size, items, amount, skippedUnverified, failed } });
  } catch (error) {
    console.error('admin losses bulkWriteOff error:', error);
    return res.status(500).json({ success: false, message: 'Failed to write off' });
  }
};

// ─── POST /api/admin/losses/recovery/restore ─────────────────────────────────
// Undoes a write-off: the amount goes back into the Recovery Queue.
const bulkRestore = async (req, res) => {
  try {
    const ids = customerIds(req.body);
    if (!ids.length) return res.status(400).json({ success: false, message: 'Select at least one customer' });
    if (ids.length > 100) return res.status(400).json({ success: false, message: 'Select at most 100 customers at a time' });

    const records = await LossRecord.find({ ...QUEUE_BASE, ...QUEUE_VIEWS.lost, userId: { $in: ids } });
    let amount = 0;
    let items = 0;
    let failed = 0;
    const customers = new Set();
    for (const record of records) {
      const was = record.writeOff?.amount || 0;
      try {
        record.writeOff = { amount: 0 };
        lossService.addHistory(record, 'Write-off reversed', req.admin, `${fmt(was)} back to outstanding`);
        await record.save();
        amount += was;
        items += 1;
        customers.add(String(record.userId));
      } catch (e) {
        failed += 1;
        console.error('bulk restore failed for', record.lossId, e.message);
      }
    }
    return res.json({ success: true, data: { customers: customers.size, items, amount, failed } });
  } catch (error) {
    console.error('admin losses bulkRestore error:', error);
    return res.status(500).json({ success: false, message: 'Failed to restore' });
  }
};

// ─── GET /api/admin/losses/:id ───────────────────────────────────────────────
const getOne = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } })
      .populate(POPULATE)
      .populate('maintenanceLogIds', 'category amount date remark')
      .populate('recoveries.recordedBy', 'name')
      .populate('writeOff.by', 'name')
      .lean();
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });
    if (record.source === 'challan_check' && record.userId) record.match = await lossService.matchEvidence(record);
    await attachBookedBy([record]);
    return res.json({ success: true, data: record });
  } catch (error) {
    console.error('admin losses getOne error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load loss record' });
  }
};

// Validates and applies the editable fields shared by create and update.
// Returns an error message, or null.
const applyFields = async (record, body, isCreate) => {
  if (body.type !== undefined) {
    if (!LOSS_TYPES.includes(body.type)) return 'Invalid loss type';
    record.type = body.type;
  }

  if (body.vehicleType !== undefined) {
    if (!['car', 'tempo'].includes(body.vehicleType)) return 'Invalid vehicle type';
    record.vehicleType = body.vehicleType;
  }

  if (record.vehicleType === 'tempo') {
    // Tempo Traveller: its own vehicles and bookings; no car fields.
    record.carId = undefined;
    record.bookingId = undefined;
    if (body.tempoBookingId !== undefined && body.tempoBookingId !== '') {
      if (!isId(body.tempoBookingId)) return 'Invalid Tempo booking';
      const tb = await TempoBooking.findById(body.tempoBookingId).select('tempoId userId endTime').lean();
      if (!tb) return 'Tempo booking not found';
      record.tempoBookingId = tb._id;
      record.tempoId = tb.tempoId;
      record.userId = tb.userId;
      if (isCreate && !body.incidentDate) record.incidentDate = tb.endTime;
    } else if (body.tempoBookingId === '') {
      record.tempoBookingId = undefined;
    }
    if (!record.tempoBookingId && body.tempoId !== undefined) {
      if (!isId(body.tempoId)) return 'Invalid Tempo Traveller';
      const t = await TempoTraveller.findById(body.tempoId).select('_id').lean();
      if (!t) return 'Tempo Traveller not found';
      record.tempoId = t._id;
    }
    if (!record.tempoBookingId && body.userId !== undefined) {
      if (body.userId === '') record.userId = undefined;
      else if (!isId(body.userId)) return 'Invalid customer';
      else record.userId = body.userId;
    }
    if (!record.tempoId) return 'Select a Tempo Traveller';
  } else {
    record.tempoId = undefined;
    record.tempoBookingId = undefined;
    if (body.bookingId !== undefined && body.bookingId !== '') {
      if (!isId(body.bookingId)) return 'Invalid booking';
      const booking = await Booking.findById(body.bookingId).select('carId userId cityId endTime').lean();
      if (!booking) return 'Booking not found';
      record.bookingId = booking._id;
      // The booking decides car, customer and city — keeps the record consistent.
      record.carId = booking.carId;
      record.userId = booking.userId;
      record.cityId = booking.cityId;
      if (isCreate && !body.incidentDate) record.incidentDate = booking.endTime;
    } else if (body.bookingId === '') {
      record.bookingId = undefined;
    }

    if (!record.bookingId && body.carId !== undefined) {
      if (!isId(body.carId)) return 'Invalid car';
      const car = await Car.findById(body.carId).select('cityId').lean();
      if (!car) return 'Car not found';
      record.carId = car._id;
      record.cityId = car.cityId;
    }
    if (!record.bookingId && body.userId !== undefined) {
      if (body.userId === '') record.userId = undefined;
      else if (!isId(body.userId)) return 'Invalid customer';
      else record.userId = body.userId;
    }
    if (!record.carId) return 'Select a car';
  }

  if (body.incidentDate !== undefined && body.incidentDate !== '') {
    const d = new Date(body.incidentDate);
    if (isNaN(d)) return 'Invalid incident date';
    record.incidentDate = d;
  }
  if (body.description !== undefined) record.description = String(body.description).slice(0, 2000);
  if (body.companyLiability !== undefined) record.companyLiability = body.companyLiability === true || body.companyLiability === 'true';

  for (const [field, label] of [['estimatedCost', 'Estimated cost'], ['customerCharged', 'Amount charged to customer']]) {
    if (body[field] !== undefined) {
      const m = money(body[field], label);
      if (m.error) return m.error;
      record[field] = m.value ?? 0;
    }
  }
  if (body.actualCost !== undefined) {
    const m = money(body.actualCost, 'Actual cost');
    if (m.error) return m.error;
    record.actualCost = m.value; // blank clears it → falls back to the estimate
    record.actualCostFromBills = false;
  }

  if (body.maintenanceLogIds !== undefined) {
    const ids = (Array.isArray(body.maintenanceLogIds) ? body.maintenanceLogIds : String(body.maintenanceLogIds).split(','))
      .map((s) => String(s).trim()).filter(Boolean);
    if (ids.some((id) => !isId(id))) return 'Invalid repair bill';
    const logs = await MaintenanceLog.find({ _id: { $in: ids }, carId: record.carId }).select('amount lossRecordId').lean();
    if (logs.length !== ids.length) return 'Repair bills must belong to this car';
    const taken = logs.find((l) => l.lossRecordId && String(l.lossRecordId) !== String(record._id));
    if (taken) return 'One of these repair bills is already linked to another loss';
    record.maintenanceLogIds = logs.map((l) => l._id);
    // Linked repair bills ARE the actual cost unless one was typed explicitly.
    if (body.actualCost === undefined && logs.length) {
      record.actualCost = logs.reduce((s, l) => s + (l.amount || 0), 0);
      record.actualCostFromBills = true;
    } else if (body.actualCost === undefined && !logs.length && record.actualCostFromBills) {
      record.actualCost = undefined; // its bills were all unlinked
      record.actualCostFromBills = false;
    }
    // The bill side of the link (shown on Car Maintenance).
    await MaintenanceLog.updateMany({ lossRecordId: record._id, _id: { $nin: record.maintenanceLogIds } }, { $unset: { lossRecordId: 1 } });
    if (ids.length) await MaintenanceLog.updateMany({ _id: { $in: record.maintenanceLogIds } }, { $set: { lossRecordId: record._id } });
  }

  if (body.challanNumber !== undefined) {
    const num = String(body.challanNumber).trim();
    if (num) {
      const clash = await LossRecord.exists({ 'challan.challanNumber': num, _id: { $ne: record._id } });
      if (clash) return `Challan ${num} is already on another loss record`;
      record.set('challan.challanNumber', num);
    } else {
      record.set('challan.challanNumber', undefined);
    }
  }
  return null;
};

// ─── POST /api/admin/losses ──────────────────────────────────────────────────
// The record a new or edited entry would repeat, if any: one Unpaid Dues and
// one Damage per booking. A challan with its own number is a different
// challan, unless the closing bill has already charged challans (its total
// may include this one).
const duplicateOf = async (type, bookingId, tempoBookingId, challanNumber, exceptId) => {
  const link = bookingId ? 'bookingId' : tempoBookingId ? 'tempoBookingId' : null;
  if (!link || !['unpaid_dues', 'damage', 'challan'].includes(type)) return null;
  const query = { [link]: bookingId || tempoBookingId, type, isDeleted: { $ne: true } };
  if (exceptId) query._id = { $ne: exceptId };
  if (type === 'challan' && challanNumber) query.source = 'closing_bill';
  return LossRecord.findOne(query).sort({ createdAt: 1 });
};

// Adds what was typed into the existing record. Nothing is removed, and an
// amount already on the record is never changed or added to.
const mergeInto = async (target, entry, admin) => {
  const text = String(entry.description || '').trim();
  if (text && !String(target.description || '').includes(text)) {
    target.description = [target.description, text].filter(Boolean).join(' · ');
  }
  if (entry.mediaUrls?.length) target.mediaUrls.push(...entry.mediaUrls);
  const typed = entry.actualCost || entry.estimatedCost || entry.customerCharged || 0;
  if (!target.cost() && !target.customerCharged) {
    target.estimatedCost = entry.estimatedCost;
    if (entry.actualCost) target.actualCost = entry.actualCost;
    target.customerCharged = entry.customerCharged;
  }
  const number = entry.challan?.challanNumber;
  if (number) {
    if (!target.challan?.challanNumber) target.set('challan.challanNumber', number);
    else target.coveredChallans.push({ number, amount: typed });
  }
  if (entry.maintenanceLogIds?.length) {
    target.maintenanceLogIds.addToSet(...entry.maintenanceLogIds);
    await MaintenanceLog.updateMany({ _id: { $in: entry.maintenanceLogIds } }, { $set: { lossRecordId: target._id } });
  }
  lossService.addHistory(target, 'Repeat entry merged', admin, `Entered again for ${fmt(typed)}${number ? ` (challan ${number})` : ''}; kept as one record`);
  await target.save();
  return target;
};

const createLoss = async (req, res) => {
  try {
    if (!req.body.type) return res.status(400).json({ success: false, message: 'Loss type is required' });
    const draft = new LossRecord({ type: req.body.type, source: 'manual' });
    const err = await applyFields(draft, req.body, true);
    if (err) return res.status(400).json({ success: false, message: err });

    // The id is kept: repair bills picked on the form already point to it.
    const fields = draft.toObject();
    delete fields.history;
    fields.mediaUrls = (req.files || []).map(getFileUrl).filter(Boolean);

    // One record per loss on a booking: a repeat entry is added into the
    // record that's already there instead of counting the money twice.
    const same = await duplicateOf(fields.type, fields.bookingId, fields.tempoBookingId, fields.challan?.challanNumber);
    if (same) {
      if (['recovered', 'written_off'].includes(same.status)) {
        return res.status(409).json({ success: false, message: `This booking already has ${same.lossId}, which is closed. Open and edit that one instead.` });
      }
      const merged = await mergeInto(same, fields, req.admin);
      return res.json({ success: true, data: merged, merged: true, message: `This booking already had ${merged.lossId}, so your entry was added to it. Its amount stays ${fmt(merged.cost() || merged.customerCharged)} — edit it if this is extra money.` });
    }

    const record = await lossService.create(fields, req.admin, 'Created', `${req.body.type} loss logged by hand`);
    return res.status(201).json({ success: true, data: record });
  } catch (error) {
    console.error('admin losses create error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create loss record' });
  }
};

// ─── PUT /api/admin/losses/:id ───────────────────────────────────────────────
const updateLoss = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });

    // Changing the type or booking must not turn this into a second record.
    const next = (key) => (req.body[key] !== undefined ? req.body[key] : record[key]);
    const type = req.body.type || record.type;
    const [bookingId, tempoBookingId] = [next('bookingId'), next('tempoBookingId')];
    if (type !== record.type || String(bookingId || '') !== String(record.bookingId || '') || String(tempoBookingId || '') !== String(record.tempoBookingId || '')) {
      const number = req.body.challanNumber !== undefined ? String(req.body.challanNumber).trim() : record.challan?.challanNumber;
      const same = await duplicateOf(type, isId(String(bookingId || '')) ? bookingId : null, isId(String(tempoBookingId || '')) ? tempoBookingId : null, number, record._id);
      if (same) return res.status(409).json({ success: false, message: `That booking already has ${same.lossId} of this type. Open and edit that one instead.` });
    }

    const before = { cost: record.cost(), status: record.status, booking: String(record.bookingId || record.tempoBookingId || '') };
    const err = await applyFields(record, req.body, false);
    if (err) return res.status(400).json({ success: false, message: err });
    // An admin who picks the booking by hand has made the customer match themselves.
    const bookingNow = String(record.bookingId || record.tempoBookingId || '');
    if (record.source === 'challan_check' && bookingNow && bookingNow !== before.booking) {
      record.set('challan.matchVerifiedAt', new Date());
      record.set('challan.matchVerifiedBy', req.admin.name);
    }

    const added = (req.files || []).map(getFileUrl).filter(Boolean);
    if (added.length) record.mediaUrls.push(...added);
    if (Array.isArray(req.body.removeMedia)) {
      record.mediaUrls = record.mediaUrls.filter((u) => !req.body.removeMedia.includes(u));
    }

    const changes = [];
    if (record.cost() !== before.cost) changes.push(`cost ${fmt(before.cost)} → ${fmt(record.cost())}`);
    if (added.length) changes.push(`${added.length} file(s) added`);
    lossService.addHistory(record, 'Edited', req.admin, changes.join('; ') || 'Details updated');
    await record.save();

    const fresh = await LossRecord.findById(record._id).populate(POPULATE).lean();
    return res.json({ success: true, data: fresh });
  } catch (error) {
    console.error('admin losses update error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update loss record' });
  }
};

// ─── POST /api/admin/losses/:id/recoveries ───────────────────────────────────
const addRecovery = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });

    const m = money(req.body.amount, 'Amount');
    if (m.error || !m.value) return res.status(400).json({ success: false, message: m.error || 'Enter an amount greater than 0' });
    const source = req.body.source || 'customer';
    const mode = req.body.mode || 'upi';
    if (!RECOVERY_SOURCES.includes(source)) return res.status(400).json({ success: false, message: 'Invalid recovery source' });
    if (!RECOVERY_MODES.includes(mode) || mode === 'booking') return res.status(400).json({ success: false, message: 'Invalid payment mode' });

    // Over-recovery is almost always a typo; only a super admin can confirm it.
    const remaining = Math.max(0, record.cost() - record.recoveredTotal);
    const overrideOk = req.admin?.role === 'super_admin' && (req.body.allowExcess === true || req.body.allowExcess === 'true');
    if (m.value > remaining && !overrideOk) {
      return res.status(400).json({
        success: false,
        message: `Amount is more than the ${fmt(remaining)} still to recover${req.admin?.role === 'super_admin' ? ' — confirm to record it anyway' : ''}`,
        code: 'EXCESS_RECOVERY',
      });
    }

    const date = req.body.date && !isNaN(new Date(req.body.date)) ? new Date(req.body.date) : new Date();
    record.recoveries.push({
      amount: m.value,
      source,
      mode,
      date,
      note: req.body.note ? String(req.body.note).slice(0, 500) : undefined,
      screenshotUrl: req.file ? getFileUrl(req.file) : undefined,
      recordedBy: req.admin._id,
    });
    lossService.addHistory(record, 'Recovery added', req.admin, `${fmt(m.value)} from ${source} via ${mode}`);
    await record.save();
    return res.json({ success: true, data: record });
  } catch (error) {
    console.error('admin losses addRecovery error:', error);
    return res.status(500).json({ success: false, message: 'Failed to record recovery' });
  }
};

// ─── DELETE /api/admin/losses/:id/recoveries/:rid (super admin) ──────────────
const deleteRecovery = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const entry = record.recoveries.id(req.params.rid);
    if (!entry) return res.status(404).json({ success: false, message: 'Recovery entry not found' });
    if (entry.auto) {
      return res.status(400).json({ success: false, message: 'This amount comes from the booking\'s payments — change the booking or its closing bill instead' });
    }
    if (entry.paymentLinkId) {
      return res.status(400).json({ success: false, message: 'This was paid through a Razorpay payment link and can\'t be removed here' });
    }
    if (entry.claimId) {
      return res.status(400).json({ success: false, message: 'This is an insurance payout — change the insurance claim instead' });
    }
    const amount = entry.amount;
    entry.deleteOne();
    lossService.addHistory(record, 'Recovery removed', req.admin, `${fmt(amount)} removed`);
    await record.save();
    return res.json({ success: true, data: record });
  } catch (error) {
    console.error('admin losses deleteRecovery error:', error);
    return res.status(500).json({ success: false, message: 'Failed to remove recovery' });
  }
};

// ─── POST /api/admin/losses/:id/write-off (super admin) ──────────────────────
const writeOff = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 5) return res.status(400).json({ success: false, message: 'Give a reason for the write-off' });
    if (record.outstanding <= 0) return res.status(400).json({ success: false, message: 'Nothing is outstanding on this record' });

    const amount = record.outstanding + (record.writeOff?.amount || 0);
    record.writeOff = { amount, reason, by: req.admin._id, at: new Date() };
    lossService.addHistory(record, 'Written off', req.admin, `${fmt(record.outstanding)} written off — ${reason}`);
    await record.save();
    return res.json({ success: true, data: record });
  } catch (error) {
    console.error('admin losses writeOff error:', error);
    return res.status(500).json({ success: false, message: 'Failed to write off' });
  }
};

// ─── POST /api/admin/losses/:id/write-off/reverse (super admin) ──────────────
const reverseWriteOff = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const amount = record.writeOff?.amount || 0;
    if (!amount) return res.status(400).json({ success: false, message: 'This record has no write-off' });
    record.writeOff = { amount: 0 };
    lossService.addHistory(record, 'Write-off reversed', req.admin, `${fmt(amount)} back to outstanding`);
    await record.save();
    return res.json({ success: true, data: record });
  } catch (error) {
    console.error('admin losses reverseWriteOff error:', error);
    return res.status(500).json({ success: false, message: 'Failed to reverse write-off' });
  }
};

// ─── DELETE /api/admin/losses/:id (super admin, soft delete) ─────────────────
const deleteLoss = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });
    record.isDeleted = true;
    await MaintenanceLog.updateMany({ lossRecordId: record._id }, { $unset: { lossRecordId: 1 } });
    // Free the challan number so a later check can log it again if needed.
    if (record.challan?.challanNumber) {
      lossService.addHistory(record, 'Deleted', req.admin, `Challan ${record.challan.challanNumber} released`);
      record.set('challan.challanNumber', undefined);
    } else {
      lossService.addHistory(record, 'Deleted', req.admin);
    }
    await record.save();
    return res.json({ success: true });
  } catch (error) {
    console.error('admin losses delete error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete loss record' });
  }
};

// ─── POST /api/admin/losses/sync-booking/:bookingId ──────────────────────────
// Re-runs the closing-bill sync for one booking (e.g. after editing it).
const syncBooking = async (req, res) => {
  try {
    if (!isId(req.params.bookingId)) return res.status(404).json({ success: false, message: 'Booking not found' });
    const booking = await Booking.findById(req.params.bookingId);
    if (!booking?.closingBill?.closedAt) return res.status(400).json({ success: false, message: 'Booking has no closing bill yet' });
    await lossService.syncFromClosingBill(booking, req.admin);
    const rows = await LossRecord.find({ bookingId: booking._id, isDeleted: { $ne: true } }).populate(POPULATE).lean();
    return res.json({ success: true, data: rows });
  } catch (error) {
    console.error('admin losses syncBooking error:', error);
    return res.status(500).json({ success: false, message: 'Failed to sync booking' });
  }
};

// ─── GET /api/admin/losses/customer-risk?userIds=a,b | ?mobile=98xxxxxxxx ──────
// What each customer still owes across all their loss records — for the
// warning shown when booking for them and the badge on the user list.
const mobileVariants = (m) => {
  const d = String(m || '').replace(/\D/g, '');
  const ten = d.slice(-10);
  return ten.length === 10 ? [ten, `91${ten}`, `+91${ten}`, `0${ten}`] : [];
};

// Same test as LossRecord.UNVERIFIED_MATCH, for use inside $group.
const UNVERIFIED_EXPR = { $and: [{ $eq: ['$source', 'challan_check'] }, { $eq: [{ $ifNull: ['$challan.matchVerifiedAt', null] }, null] }] };

const customerRisk = async (req, res) => {
  try {
    let ids = String(req.query.userIds || '').split(',').map((x) => x.trim()).filter(isId);
    let user = null;
    if (!ids.length && req.query.mobile) {
      const variants = mobileVariants(req.query.mobile);
      if (variants.length) {
        user = await User.findOne({ mobile: { $in: variants } }).select('name mobile isBlocked').lean();
        if (user) ids = [String(user._id)];
      }
    }
    if (!ids.length) return res.json({ success: true, data: {}, user: null });
    ids = ids.slice(0, 200);
    // One customer → also return them, so the warning knows if they're
    // already blocked (the block endpoint toggles, so this matters).
    if (!user && ids.length === 1) {
      user = await User.findById(ids[0]).select('name mobile isBlocked').lean();
    }

    const agg = await LossRecord.aggregate([
      { $match: { isDeleted: { $ne: true }, userId: { $in: ids.map((i) => new mongoose.Types.ObjectId(i)) } } },
      {
        $group: {
          _id: '$userId',
          totalCount: { $sum: 1 },
          totalCost: { $sum: COST_EXPR },
          outstanding: { $sum: { $cond: [{ $or: [{ $eq: ['$companyLiability', true] }, UNVERIFIED_EXPR] }, 0, '$outstanding'] } },
          openCount: {
            $sum: { $cond: [{ $and: [{ $gt: ['$outstanding', 0] }, { $ne: ['$companyLiability', true] }, { $not: [UNVERIFIED_EXPR] }] }, 1, 0] },
          },
          // Written off as lost: no longer chased, but staff should still see it.
          writtenOff: { $sum: { $cond: [{ $or: [{ $eq: ['$companyLiability', true] }, UNVERIFIED_EXPR] }, 0, { $ifNull: ['$writeOff.amount', 0] }] } },
          // Chargebacks are filed as company liability (nobody is chased),
          // but they're still a red flag on the customer.
          chargebackCount: { $sum: { $cond: [{ $eq: ['$type', 'chargeback'] }, 1, 0] } },
          chargebackCost: { $sum: { $cond: [{ $eq: ['$type', 'chargeback'] }, COST_EXPR, 0] } },
        },
      },
    ]);
    const data = Object.fromEntries(agg.map((a) => [String(a._id), {
      totalCount: a.totalCount, totalCost: a.totalCost, outstanding: a.outstanding, openCount: a.openCount, writtenOff: a.writtenOff,
      chargebackCount: a.chargebackCount, chargebackCost: a.chargebackCost,
    }]));
    return res.json({ success: true, data, user });
  } catch (error) {
    console.error('admin losses customerRisk error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load customer risk' });
  }
};

// ─── GET /api/admin/losses/leakage?from=&to= ─────────────────────────────────
// Revenue given away as discounts: goodwill discounts at closing (by who
// closed the booking) and coupon discounts at booking time.
const leakage = async (req, res) => {
  try {
    const range = (field) => {
      const r = {};
      if (req.query.from) r.$gte = startOfDay(req.query.from);
      if (req.query.to) r.$lte = endOfDay(req.query.to);
      return Object.keys(r).length ? { [field]: r } : {};
    };
    const base = { isDeleted: { $ne: true }, status: { $ne: 'cancelled' } };
    const closingMatch = { ...base, ...range('closingBill.closedAt'), 'closingBill.discountAmount': { $gt: 0 } };
    const couponMatch = { ...base, ...range('createdAt'), discount: { $gt: 0 } };
    const month = (field) => ({ $dateToString: { format: '%Y-%m', date: field, timezone: '+05:30' } });

    const [closingByStaff, closingBySales, closingTop, couponByCode, couponBySales, closingMonthly, couponMonthly, totalsAgg] = await Promise.all([
      Booking.aggregate([
        { $match: closingMatch },
        { $group: { _id: { $ifNull: ['$closingBill.closedBy.name', 'Not recorded'] }, count: { $sum: 1 }, amount: { $sum: '$closingBill.discountAmount' } } },
        { $sort: { amount: -1 } },
      ]),
      Booking.aggregate([
        { $match: closingMatch },
        { $group: { _id: { $ifNull: ['$bookedBy', 'Not set'] }, count: { $sum: 1 }, amount: { $sum: '$closingBill.discountAmount' } } },
        { $sort: { amount: -1 } },
      ]),
      Booking.find(closingMatch)
        .select('bookingId userId carId bookingFare closingBill.discountAmount closingBill.discountType closingBill.discountValue closingBill.closedAt closingBill.closedBy closingBill.notes bookedBy')
        .populate('userId', 'name mobile')
        .populate('carId', 'name registrationNo')
        .sort({ 'closingBill.discountAmount': -1 })
        .limit(25)
        .lean(),
      Booking.aggregate([
        { $match: couponMatch },
        { $group: { _id: { $ifNull: ['$couponCode', 'No code (manual)'] }, count: { $sum: 1 }, amount: { $sum: '$discount' } } },
        { $sort: { amount: -1 } },
      ]),
      Booking.aggregate([
        { $match: couponMatch },
        { $group: { _id: { $ifNull: ['$bookedBy', 'Not set'] }, count: { $sum: 1 }, amount: { $sum: '$discount' } } },
        { $sort: { amount: -1 } },
      ]),
      Booking.aggregate([
        { $match: closingMatch },
        { $group: { _id: month('$closingBill.closedAt'), amount: { $sum: '$closingBill.discountAmount' } } },
      ]),
      Booking.aggregate([
        { $match: couponMatch },
        { $group: { _id: month('$createdAt'), amount: { $sum: '$discount' } } },
      ]),
      Booking.aggregate([
        { $match: { ...base, ...range('createdAt') } },
        { $group: { _id: null, fare: { $sum: { $ifNull: ['$bookingFare', 0] } } } },
      ]),
    ]);

    const months = new Map();
    closingMonthly.forEach((m) => months.set(m._id, { month: m._id, closing: m.amount, coupon: 0 }));
    couponMonthly.forEach((m) => months.set(m._id, { ...(months.get(m._id) || { month: m._id, closing: 0 }), coupon: m.amount }));
    // Bookings cancelled AFTER money was paid: the rental that won't happen,
    // what went back to the customer, and what was kept as a cancellation fee.
    const cancelAt = { $ifNull: ['$cancelledAt', '$updatedAt'] };
    const cancelRange = {};
    if (req.query.from) cancelRange.$gte = startOfDay(req.query.from);
    if (req.query.to) cancelRange.$lte = endOfDay(req.query.to);
    const cancelPipeline = (fareField) => [
      { $match: { isDeleted: { $ne: true }, status: 'cancelled', amountPaid: { $gt: 0 } } },
      { $addFields: { cancelAt } },
      ...(Object.keys(cancelRange).length ? [{ $match: { cancelAt: cancelRange } }] : []),
      { $addFields: { fare: { $ifNull: [fareField, 0] }, refunded: { $ifNull: ['$refundAmount', 0] } } },
    ];
    const sumCancel = (fareField) => [
      ...cancelPipeline(fareField),
      { $group: { _id: null, count: { $sum: 1 }, rental: { $sum: '$fare' }, paid: { $sum: '$amountPaid' }, refunded: { $sum: '$refunded' } } },
    ];
    const reasonCancel = (fareField) => [
      ...cancelPipeline(fareField),
      { $group: { _id: { $toLower: { $trim: { input: { $ifNull: ['$cancellationReason', ''] } } } }, count: { $sum: 1 }, rental: { $sum: '$fare' } } },
    ];
    const TempoBookingModel = require('../../models/TempoBooking');
    const [carCancel, tempoCancel, carReasons, tempoReasons] = await Promise.all([
      Booking.aggregate(sumCancel('$bookingFare')),
      TempoBookingModel.aggregate(sumCancel('$baseFare')),
      Booking.aggregate(reasonCancel('$bookingFare')),
      TempoBookingModel.aggregate(reasonCancel('$baseFare')),
    ]);
    const cc = (carCancel[0] || {}); const tc = (tempoCancel[0] || {});
    const reasonMap = new Map();
    [...carReasons, ...tempoReasons].forEach((r) => {
      const k = r._id || 'No reason given';
      const cur = reasonMap.get(k) || { name: k, count: 0, amount: 0 };
      cur.count += r.count; cur.amount += r.rental; reasonMap.set(k, cur);
    });
    const paidTotal = (cc.paid || 0) + (tc.paid || 0);
    const refundedTotal = (cc.refunded || 0) + (tc.refunded || 0);
    const cancellations = {
      count: (cc.count || 0) + (tc.count || 0),
      rental: (cc.rental || 0) + (tc.rental || 0),
      paid: paidTotal,
      refunded: refundedTotal,
      kept: Math.max(0, paidTotal - refundedTotal),
      byReason: [...reasonMap.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    };

    const closingTotal = closingByStaff.reduce((s, r) => s + r.amount, 0);
    const couponTotal = couponByCode.reduce((s, r) => s + r.amount, 0);
    const fare = totalsAgg[0]?.fare || 0;
    const rows = (arr) => arr.map((r) => ({ name: r._id, count: r.count, amount: r.amount }));

    return res.json({
      success: true,
      data: {
        totals: {
          closing: closingTotal,
          coupon: couponTotal,
          total: closingTotal + couponTotal,
          rentalFare: fare,
          shareOfFare: fare ? Math.round(((closingTotal + couponTotal) / fare) * 1000) / 10 : 0,
        },
        closingByStaff: rows(closingByStaff),
        closingBySales: rows(closingBySales),
        couponByCode: rows(couponByCode),
        couponBySales: rows(couponBySales),
        largestClosingDiscounts: closingTop,
        cancellations,
        monthly: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
      },
    });
  } catch (error) {
    console.error('admin losses leakage error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load discounts report' });
  }
};

// ─── GET /api/admin/losses/downtime?from=&to= ────────────────────────────────
const downtime = async (req, res) => {
  try {
    const downtimeService = require('../../services/downtimeService');
    const data = await downtimeService.report({
      from: req.query.from ? startOfDay(req.query.from) : undefined,
      to: req.query.to ? endOfDay(req.query.to) : undefined,
    });
    return res.json({ success: true, data });
  } catch (error) {
    console.error('admin losses downtime error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load downtime report' });
  }
};

// ─── GET /api/admin/losses/reminders/config ──────────────────────────────────
// GET /api/admin/losses/customers/:userId/reminder — what one combined
// reminder to this customer would say.
const customerReminderPreview = async (req, res) => {
  try {
    const data = isId(req.params.userId) ? await lossService.previewCustomerReminder(req.params.userId) : null;
    if (!data) return res.status(404).json({ success: false, message: 'Nothing is outstanding for this customer' });
    return res.json({ success: true, data });
  } catch (error) {
    console.error('admin losses customerReminderPreview error:', error);
    return res.status(500).json({ success: false, message: 'Failed to prepare the reminder' });
  }
};

// POST /api/admin/losses/customers/:userId/remind
const remindCustomer = async (req, res) => {
  try {
    if (!isId(req.params.userId)) return res.status(404).json({ success: false, message: 'Customer not found' });
    const asked = Array.isArray(req.body?.recipients) ? req.body.recipients : ['customer'];
    const recipients = [...new Set(asked.filter((x) => x === 'customer' || x === 'booked_by'))];
    if (!recipients.length) return res.status(400).json({ success: false, message: 'Choose who to remind' });
    const result = await lossService.sendCustomerReminder(req.params.userId, req.admin, { recipients });
    if (!result.success) return res.status(400).json({ success: false, message: result.error });
    return res.json({ success: true, results: result.results });
  } catch (error) {
    console.error('admin losses remindCustomer error:', error);
    return res.status(500).json({ success: false, message: 'Failed to send the reminder' });
  }
};

const reminderConfig = async (req, res) => res.json({
  success: true,
  data: {
    configured: lossService.remindersConfigured(),
    staffConfigured: lossService.staffRemindersConfigured(),
    autoEnabled: lossService.scheduledRemindersOn(),
    scheduleDays: lossService.reminderScheduleDays(),
  },
});

// ─── POST /api/admin/losses/:id/remind ───────────────────────────────────────
const remind = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    // Who to remind: the customer (default), the team member who made the
    // booking ("booked_by"), or both.
    const asked = Array.isArray(req.body?.recipients) ? req.body.recipients : ['customer'];
    const recipients = [...new Set(asked.filter((x) => x === 'customer' || x === 'booked_by'))];
    if (!recipients.length) return res.status(400).json({ success: false, message: 'Choose who to remind' });
    const result = await lossService.sendReminder(req.params.id, req.admin, false, { recipients });
    if (!result.success) return res.status(400).json({ success: false, message: result.error });
    return res.json({ success: true, results: result.results });
  } catch (error) {
    console.error('admin losses remind error:', error);
    return res.status(500).json({ success: false, message: 'Failed to send reminder' });
  }
};

// ─── POST /api/admin/losses/:id/verify-match   { correct: true | false } ─────
const verifyMatch = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const record = await LossRecord.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!record) return res.status(404).json({ success: false, message: 'Loss record not found' });
    if (record.source !== 'challan_check' || !record.userId) {
      return res.status(400).json({ success: false, message: 'This record has no challan match to confirm' });
    }
    const correct = req.body?.correct === true || req.body?.correct === 'true';
    if (correct) {
      record.companyLiability = false;
      record.set('challan.matchVerifiedAt', new Date());
      record.set('challan.matchVerifiedBy', req.admin.name);
      lossService.addHistory(record, 'Customer match confirmed', req.admin, 'Challan checked against the booking');
    } else {
      record.companyLiability = true;
      record.set('challan.matchVerifiedAt', undefined);
      record.set('challan.matchVerifiedBy', undefined);
      lossService.addHistory(record, 'Customer match rejected', req.admin, 'Not this customer — moved to company liability');
    }
    await record.save();
    return res.json({ success: true, data: record });
  } catch (error) {
    console.error('admin losses verifyMatch error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update the match' });
  }
};

module.exports = {
  recoveryBookings,
  verifyMatch,
  customerRisk,
  leakage,
  downtime,
  reminderConfig,
  remind,
  customerReminderPreview,
  remindCustomer,
  list,
  summary,
  exportCsv,
  recoveryQueue,
  recoverySummary,
  bulkWriteOff,
  bulkRestore,
  getOne,
  createLoss,
  updateLoss,
  addRecovery,
  deleteRecovery,
  writeOff,
  reverseWriteOff,
  deleteLoss,
  syncBooking,
};
