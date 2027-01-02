const Booking = require('../../models/Booking');
const LossRecord = require('../../models/LossRecord');
const User = require('../../models/User');
const Car = require('../../models/Car');
const TeamMember = require('../../models/TeamMember');
const { normalizeName, cleanDisplayName, buildMemberIndex } = require('../../utils/bookedBy');
const { startOfDay, endOfDay } = require('../../utils/dateRange');

// Shifting a UTC instant by the fixed IST offset means its UTC-getter
// calendar fields (year/month) equal the true IST calendar date — the same
// trick used elsewhere in this codebase to avoid depending on the server
// process's own timezone (which is commonly UTC in production).
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// GET /api/admin/reports/revenue
const getRevenueReport = async (req, res) => {
  try {
    const { from, to, groupBy = 'day' } = req.query;
    const fromDate = from ? new Date(from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const toDate = to ? new Date(to) : new Date();

    const dateFormat = groupBy === 'month' ? '%Y-%m' : '%Y-%m-%d';

    const [revenueData, cityBreakdown, summary] = await Promise.all([
      Booking.aggregate([
        {
          $match: {
            createdAt: { $gte: fromDate, $lte: toDate },
            status: { $in: ['confirmed', 'active', 'completed'] },
            isDeleted: { $ne: true },
          },
        },
        {
          $group: {
            _id: { $dateToString: { format: dateFormat, date: '$createdAt' } },
            totalRevenue: { $sum: '$totalAmount' },
            collectedRevenue: { $sum: '$amountPaid' },
            bookingCount: { $sum: 1 },
            avgBookingValue: { $avg: '$totalAmount' },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Booking.aggregate([
        {
          $match: {
            createdAt: { $gte: fromDate, $lte: toDate },
            status: { $in: ['confirmed', 'active', 'completed'] },
            isDeleted: { $ne: true },
          },
        },
        {
          $group: {
            _id: '$cityId',
            totalRevenue: { $sum: '$totalAmount' },
            bookingCount: { $sum: 1 },
          },
        },
        { $lookup: { from: 'cities', localField: '_id', foreignField: '_id', as: 'city' } },
        { $unwind: { path: '$city', preserveNullAndEmptyArrays: true } },
        { $project: { cityName: '$city.name', totalRevenue: 1, bookingCount: 1 } },
        { $sort: { totalRevenue: -1 } },
      ]),
      Booking.aggregate([
        {
          $match: {
            createdAt: { $gte: fromDate, $lte: toDate },
            status: { $in: ['confirmed', 'active', 'completed'] },
            isDeleted: { $ne: true },
          },
        },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: '$totalAmount' },
            collectedRevenue: { $sum: '$amountPaid' },
            bookingCount: { $sum: 1 },
            avgBookingValue: { $avg: '$totalAmount' },
          },
        },
      ]),
    ]);

    return res.json({
      success: true,
      data: {
        summary: summary[0] || { totalRevenue: 0, collectedRevenue: 0, bookingCount: 0, avgBookingValue: 0 },
        revenueData,
        cityBreakdown,
      },
    });
  } catch (error) {
    console.error('admin getRevenueReport error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate revenue report' });
  }
};

// GET /api/admin/reports/car-revenue
// GET /api/admin/reports/car-revenue?from=&to=
// Splits each booking's revenue evenly across every day of its actual rental
// period (startTime → endTime) and attributes each day to whichever month it
// falls in — a booking rented April→September no longer dumps its whole
// total into whatever month it happened to be *created* in; July's bucket
// only gets July's share. The from/to filter also now matches on the
// booking's rental period overlapping the window (not createdAt), and only
// the overlapping days count, so narrowing the date range narrows the totals
// the same way the rest of this page's filters do.
const getCarRevenueReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    const fromDate = from ? new Date(`${from}T00:00:00+05:30`) : new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const toDate = to ? new Date(`${to}T23:59:59.999+05:30`) : new Date();

    const bookings = await Booking.find({
      isDeleted: { $ne: true },
      status: { $in: ['confirmed', 'active', 'completed'] },
      startTime: { $lte: toDate },
      endTime: { $gte: fromDate },
    }).select('carId startTime endTime totalAmount amountPaid').lean();

    if (bookings.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const carIds = [...new Set(bookings.map((b) => String(b.carId)))];
    const cars = await Car.find({ _id: { $in: carIds } }, 'name registrationNo');
    const carMap = new Map(cars.map((c) => [String(c._id), c]));

    const DAY_MS = 24 * 60 * 60 * 1000;
    // carId -> monthKey -> { totalRevenue, collectedRevenue, bookingIds }
    const buckets = new Map();

    for (const b of bookings) {
      const start = new Date(b.startTime);
      const end = new Date(b.endTime);
      const totalDays = Math.max((end.getTime() - start.getTime()) / DAY_MS, 1 / 24); // guard near-zero durations
      const perDayRevenue = (b.totalAmount || 0) / totalDays;
      const perDayCollected = (b.amountPaid || 0) / totalDays;

      const rangeStart = start.getTime() > fromDate.getTime() ? start : fromDate;
      const rangeEnd = end.getTime() < toDate.getTime() ? end : toDate;
      if (rangeEnd.getTime() <= rangeStart.getTime()) continue;

      // Walk the overlapping window in IST-shifted UTC terms so month
      // boundaries line up with real IST calendar months.
      let cursor = new Date(rangeStart.getTime() + IST_OFFSET_MS);
      const shiftedEnd = new Date(rangeEnd.getTime() + IST_OFFSET_MS);
      const carKey = String(b.carId);

      while (cursor.getTime() < shiftedEnd.getTime()) {
        const monthKey = `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}`;
        const nextMonthBoundary = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
        const segmentEnd = nextMonthBoundary.getTime() < shiftedEnd.getTime() ? nextMonthBoundary : shiftedEnd;
        const daysInSegment = (segmentEnd.getTime() - cursor.getTime()) / DAY_MS;

        if (!buckets.has(carKey)) buckets.set(carKey, new Map());
        const carBuckets = buckets.get(carKey);
        if (!carBuckets.has(monthKey)) {
          carBuckets.set(monthKey, { totalRevenue: 0, collectedRevenue: 0, bookingIds: new Set() });
        }
        const bucket = carBuckets.get(monthKey);
        bucket.totalRevenue += perDayRevenue * daysInSegment;
        bucket.collectedRevenue += perDayCollected * daysInSegment;
        bucket.bookingIds.add(String(b._id));

        cursor = segmentEnd;
      }
    }

    const data = [];
    for (const [carId, carBuckets] of buckets) {
      const car = carMap.get(carId);
      for (const [month, v] of carBuckets) {
        data.push({
          carId,
          month,
          totalRevenue: Math.round(v.totalRevenue),
          collectedRevenue: Math.round(v.collectedRevenue),
          bookingCount: v.bookingIds.size,
          carName: car?.name,
          registrationNo: car?.registrationNo,
        });
      }
    }
    data.sort((a, b) => (a.month === b.month ? b.totalRevenue - a.totalRevenue : a.month.localeCompare(b.month)));

    return res.json({ success: true, data });
  } catch (error) {
    console.error('admin getCarRevenueReport error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate car revenue report' });
  }
};

// GET /api/admin/reports/bookings
const getBookingStats = async (req, res) => {
  try {
    const { from, to } = req.query;
    const fromDate = from ? new Date(from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const toDate = to ? new Date(to) : new Date();

    const [statusBreakdown, paymentModeBreakdown, topCars, cancellationRate] = await Promise.all([
      Booking.aggregate([
        { $match: { createdAt: { $gte: fromDate, $lte: toDate }, isDeleted: { $ne: true } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      Booking.aggregate([
        {
          $match: {
            createdAt: { $gte: fromDate, $lte: toDate },
            status: { $in: ['confirmed', 'active', 'completed'] },
            isDeleted: { $ne: true },
          },
        },
        { $group: { _id: '$paymentMode', count: { $sum: 1 }, revenue: { $sum: '$totalAmount' } } },
      ]),
      Booking.aggregate([
        {
          $match: {
            createdAt: { $gte: fromDate, $lte: toDate },
            status: { $in: ['confirmed', 'active', 'completed'] },
            isDeleted: { $ne: true },
          },
        },
        { $group: { _id: '$carId', bookings: { $sum: 1 }, revenue: { $sum: '$totalAmount' } } },
        { $sort: { bookings: -1 } },
        { $limit: 10 },
        { $lookup: { from: 'cars', localField: '_id', foreignField: '_id', as: 'car' } },
        { $unwind: { path: '$car', preserveNullAndEmptyArrays: true } },
        { $project: { carName: '$car.name', registrationNo: '$car.registrationNo', bookings: 1, revenue: 1 } },
      ]),
      Booking.aggregate([
        { $match: { createdAt: { $gte: fromDate, $lte: toDate }, isDeleted: { $ne: true } } },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
          },
        },
      ]),
    ]);

    const rate = cancellationRate[0];
    const cancellationPct = rate && rate.total > 0
      ? Math.round((rate.cancelled / rate.total) * 100)
      : 0;

    return res.json({
      success: true,
      data: { statusBreakdown, paymentModeBreakdown, topCars, cancellationRate: cancellationPct },
    });
  } catch (error) {
    console.error('admin getBookingStats error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate booking stats' });
  }
};

// GET /api/admin/reports/team-bookings?from=&to=
// Bookings per team member by status, over the date each booking was created.
// Every booking lands in exactly one row, so the rows always add up to overall:
// variant spellings fold into their member, names with no member get their own
// row, and bookings with no name go to `unassigned`.
const getTeamBookingsReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    const match = { isDeleted: { $ne: true } };
    if (from || to) {
      match.createdAt = {};
      if (from) match.createdAt.$gte = startOfDay(from);
      if (to) match.createdAt.$lte = endOfDay(to);
    }

    const [grouped, members] = await Promise.all([
      Booking.aggregate([
        { $match: match },
        { $group: { _id: { bookedBy: '$bookedBy', status: '$status' }, count: { $sum: 1 } } },
        // Fixed order, so a name with several spellings always shows the same one.
        { $sort: { '_id.bookedBy': 1 } },
      ]),
      TeamMember.find(),
    ]);

    const emptyCounts = () => ({ total: 0, pending: 0, confirmed: 0, active: 0, completed: 0, cancelled: 0 });
    const add = (row, status, count) => {
      row.total += count;
      if (status in row) row[status] += count;
    };

    const index = buildMemberIndex(members);
    const rows = new Map();
    members
      .filter((m) => !m.isDeleted)
      .forEach((m) => rows.set(m.nameKey, { name: m.name, isMember: true, ...emptyCounts() }));
    const unassigned = emptyCounts();
    const overall = emptyCounts();

    grouped.forEach(({ _id: { bookedBy, status }, count }) => {
      add(overall, status, count);
      const key = normalizeName(bookedBy);
      if (!key) return add(unassigned, status, count);
      const member = index.get(key);
      const rowKey = member ? member.nameKey : key;
      if (!rows.has(rowKey)) {
        rows.set(rowKey, { name: member ? member.name : cleanDisplayName(bookedBy), isMember: false, ...emptyCounts() });
      }
      add(rows.get(rowKey), status, count);
    });

    return res.json({
      success: true,
      data: {
        rows: [...rows.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
        unassigned,
        overall,
      },
    });
  } catch (error) {
    console.error('admin getTeamBookingsReport error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate team bookings report' });
  }
};

// GET /api/admin/reports/settlements?from=&to=
// Full collection/refund exposure across ALL bookings (date range applies to
// createdAt, same meaning throughout this report) — not just closed ones:
//   - Pending Collection covers running/active/confirmed bookings too (using
//     the live booking.balanceDue) AND closed bookings (using
//     closingBill.settlementAmount, since extra-km/late/damage charges added
//     at closing time make the top-level balanceDue stale once a bill is
//     closed — closingBill.settlementAmount is the authoritative final due).
//   - Pending Refunds only exists post-closing (a refund is only known once
//     the final bill reconciles the security deposit), so it's always sourced
//     from closingBill.settlementAmount.
//   - statusCounts / closedCount answer "how many pending / confirmed /
//     active / completed / cancelled / closed" for the same date range.
// Self-correcting: once an admin records the recovered balance (Edit Booking
// → Amount Paid) or hits "Mark Refund Paid", updateBooking/markRefundPaid
// already keep balanceDue / closingBill.settlementAmount / refundPaid in
// sync, so a booking drops out of these lists on its own.
const getSettlementsReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    const dateConditions = [];
    if (from) dateConditions.push({ createdAt: { $gte: new Date(`${from}T00:00:00`) } });
    if (to) dateConditions.push({ createdAt: { $lte: new Date(`${to}T23:59:59.999`) } });
    const dateFilter = dateConditions.length ? { $and: dateConditions } : {};
    const notDeleted = { isDeleted: { $ne: true } };

    const [bookings, statusAgg, closedCount, tempoBookings] = await Promise.all([
      Booking.find({ ...notDeleted, ...dateFilter, status: { $ne: 'cancelled' } })
        .select('bookingId userId carId status totalAmount amountPaid balanceDue closingBill bookedBy')
        .populate('userId', 'name mobile')
        .populate('carId', 'name registrationNo')
        .sort({ createdAt: -1 }),
      Booking.aggregate([
        { $match: { ...notDeleted, ...dateFilter } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      Booking.countDocuments({ ...notDeleted, ...dateFilter, 'closingBill.closedAt': { $exists: true } }),
      // Tempo Traveller bookings share these lists (kind: 'tempo').
      require('../../models/TempoBooking').find({ ...notDeleted, ...dateFilter, status: { $ne: 'cancelled' } })
        .select('bookingId userId tempoId status totalAmount amountPaid balanceDue closingBill')
        .populate('userId', 'name mobile')
        .populate('tempoId', 'name registrationNo')
        .sort({ createdAt: -1 }),
    ]);

    const statusCounts = { pending: 0, confirmed: 0, active: 0, completed: 0, cancelled: 0 };
    statusAgg.forEach((s) => { if (s._id in statusCounts) statusCounts[s._id] = s.count; });

    // Amounts the Recovery Queue has written off (Lost / Written-Off) are no longer
    // "money we need to collect". They leave Pending Collection and are reported
    // separately. Moving a customer back in the queue makes the loss open again, so
    // it drops out of this map and the amount returns to Pending Collection.
    // (A loss that was part-paid and the rest written off is `partially_recovered`.)
    const writtenOffLosses = await LossRecord.find({
      status: { $in: ['written_off', 'partially_recovered'] }, 'writeOff.amount': { $gt: 0 },
      $or: [{ bookingId: { $ne: null } }, { tempoBookingId: { $ne: null } }],
    }).select('bookingId tempoBookingId writeOff.amount').lean();
    const writtenOff = new Map();
    writtenOffLosses.forEach((l) => {
      const key = String(l.bookingId || l.tempoBookingId);
      writtenOff.set(key, (writtenOff.get(key) || 0) + (l.writeOff?.amount || 0));
    });
    let totalWrittenOff = 0;
    let writtenOffCount = 0;
    // Pushes a pending-collection row for `due`, minus anything written off on that booking.
    const addPending = (row, due, id) => {
      const cut = Math.min(due, writtenOff.get(String(id)) || 0);
      if (cut > 0) { totalWrittenOff += cut; writtenOffCount += 1; }
      if (due - cut > 0) {
        pendingCollection.push({ ...row, amount: due - cut, ...(cut > 0 ? { writtenOff: cut } : {}) });
        totalPendingCollection += due - cut;
      }
    };

    const pendingCollection = [];
    const pendingRefunds = [];
    let totalPendingCollection = 0;
    let totalPendingRefunds = 0;

    for (const b of bookings) {
      const isClosed = !!b.closingBill?.closedAt;
      const row = {
        bookingId: b._id,
        bookingCode: b.bookingId,
        customer: b.userId?.name || 'Unknown',
        mobile: b.userId?.mobile || '',
        car: b.carId?.name || '',
        regNo: b.carId?.registrationNo || '',
        status: b.status,
        closed: isClosed,
        bookedBy: b.bookedBy || '',
      };
      if (isClosed) {
        const amount = b.closingBill.settlementAmount || 0;
        if (amount > 0) {
          addPending(row, amount, b._id);
        } else if (amount < 0 && !b.closingBill.refundPaid) {
          pendingRefunds.push({ ...row, amount: Math.abs(amount) });
          totalPendingRefunds += Math.abs(amount);
        }
      } else if ((b.balanceDue || 0) > 0) {
        addPending(row, b.balanceDue, b._id);
      }
    }
    for (const b of tempoBookings) {
      const isClosed = !!b.closingBill?.closedAt;
      const row = {
        kind: 'tempo',
        bookingId: b._id,
        bookingCode: b.bookingId,
        customer: b.userId?.name || 'Unknown',
        mobile: b.userId?.mobile || '',
        car: b.tempoId?.name || '',
        regNo: b.tempoId?.registrationNo || '',
        status: b.status,
        closed: isClosed,
        bookedBy: '',
      };
      if (isClosed) {
        const amount = b.closingBill.settlementAmount || 0;
        if (amount > 0) {
          addPending(row, amount, b._id);
        } else if (amount < 0 && !b.closingBill.refundPaid) {
          pendingRefunds.push({ ...row, amount: Math.abs(amount) });
          totalPendingRefunds += Math.abs(amount);
        }
      } else if ((b.balanceDue || 0) > 0) {
        addPending(row, b.balanceDue, b._id);
      }
    }
    pendingCollection.sort((a, b) => b.amount - a.amount);

    return res.json({
      success: true,
      data: {
        statusCounts,
        closedCount: closedCount + tempoBookings.filter((b) => b.closingBill?.closedAt).length,
        pendingCollection,
        pendingRefunds,
        totalPendingCollection,
        totalPendingRefunds,
        totalWrittenOff,
        writtenOffCount,
      },
    });
  } catch (error) {
    console.error('admin getSettlementsReport error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate settlements report' });
  }
};

module.exports = { getRevenueReport, getBookingStats, getCarRevenueReport, getSettlementsReport, getTeamBookingsReport };
