const LossRecord = require('../models/LossRecord');
const Booking = require('../models/Booking');
const BookingMedia = require('../models/BookingMedia');

// Shared Loss Management logic, used both by the admin Loss API and by the
// hooks in the booking / dent-detection / challan-check controllers.
//
// Every hook entry point (syncFromClosingBill, createFromDentDetection,
// processChallanCheck) catches its own errors: a loss-register problem must
// never make closing a booking or running a challan check fail.

const idOf = (v) => (v && v._id ? v._id : v);
const DAY_MS = 24 * 60 * 60 * 1000;

const actor = (admin) => (admin ? { by: admin._id, byName: admin.name } : { byName: 'System' });

const addHistory = (record, action, admin, details) => {
  record.history.push({ action, ...actor(admin), at: new Date(), details });
};

// LOSS-2026-00042 — sequential per calendar year. The unique index on lossId
// catches the rare race between two creates; create() retries on it.
const generateLossId = async () => {
  const year = new Date().getFullYear();
  const prefix = `LOSS-${year}-`;
  const last = await LossRecord.findOne({ lossId: { $regex: `^${prefix}` } })
    .sort({ lossId: -1 })
    .select('lossId')
    .lean();
  const next = last ? Number(last.lossId.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(next).padStart(5, '0')}`;
};

const create = async (fields, admin, action = 'Created', details) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const record = new LossRecord({ ...fields, lossId: await generateLossId() });
    if (admin) record.createdBy = admin._id;
    addHistory(record, action, admin, details);
    try {
      await record.save();
      return record;
    } catch (err) {
      const dupLossId = err?.code === 11000 && err?.keyPattern?.lossId;
      if (!dupLossId) throw err;
    }
  }
  throw new Error('Could not allocate a loss ID');
};

// ─── Closing bill ────────────────────────────────────────────────────────────
// The closing-bill lines that are losses, in the order booking money is
// applied to them (damage first: it's usually the largest and least certain).
const CLOSING_LINES = [
  { key: 'damageCharges', type: 'damage', label: 'Damage charged on closing bill' },
  { key: 'allStateChallan', type: 'challan', label: 'Challans charged on closing bill' },
  { key: 'overspeedingFine', type: 'challan', label: 'Overspeeding fine charged on closing bill' },
];

const fmt = (n) => `Rs. ${Math.round(n).toLocaleString('en-IN')}`;

// Days after a booking is closed before money still owed on it (rent, extra
// km, late fee — anything that isn't already a damage/challan line) becomes an
// "Unpaid Dues" loss in the Recovery Queue.
//   not set / 0 → flagged the moment the closing bill is saved (default)
//   N           → flagged N days after closing
//   off         → never flagged
// null means "off". If the customer pays afterwards the record follows the
// booking's balance and clears itself.
const unpaidDuesAfterDays = () => {
  const raw = String(process.env.UNPAID_DUES_AFTER_DAYS ?? '').trim().toLowerCase();
  if (raw === '') return 0;
  if (raw === 'off') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const DUES_KEY = 'unpaidDues';

// Create/update one loss record per non-zero closing-bill loss line, then
// re-derive how much of those charges the booking's own money already
// covers. Safe to call any number of times for the same booking: it never
// duplicates records, and it only rewrites the `auto` recovery entries —
// recoveries an admin entered by hand are left alone.
// Works for car bookings and (via syncFromTempoClosingBill) Tempo Traveller
// bookings — same closing-bill lines, different vehicle/booking fields.
const syncBill = async (booking, kind, admin) => {
  try {
    const bill = booking?.closingBill;
    if (!booking || !bill?.closedAt || booking.isDeleted) return;
    const tempo = kind === 'tempo';
    const linkField = tempo ? 'tempoBookingId' : 'bookingId';
    const vehicleFields = tempo
      ? { vehicleType: 'tempo', tempoId: idOf(booking.tempoId), tempoBookingId: booking._id }
      : { vehicleType: 'car', carId: idOf(booking.carId), bookingId: booking._id, cityId: idOf(booking.cityId) };

    const existing = await LossRecord.find({ [linkField]: booking._id, isDeleted: { $ne: true } });
    const incidentDate = bill.actualReturnTime || booking.endTime || bill.closedAt;

    // Money from the booking that's left over for loss charges: whatever of
    // the loss lines isn't part of the unpaid settlement. Unpaid money is
    // attributed to the loss lines first (conservative — a loss only counts
    // as recovered once the customer has actually paid in full).
    const lines = CLOSING_LINES.map((l) => ({ ...l, amount: Math.max(0, Number(bill[l.key]) || 0) }));
    const lossTotal = lines.reduce((s, l) => s + l.amount, 0);
    const unpaid = Math.max(0, Number(bill.settlementAmount) || 0);
    // The booking doesn't record which rupees were deposit and which were
    // rent, so the covered part is one "booking payments" recovery rather
    // than a guessed deposit/customer split.
    let covered = Math.max(0, lossTotal - Math.min(lossTotal, unpaid));
    // What's still unpaid once the damage/challan lines are accounted for:
    // rent, extra km, late fees and everything else on the bill.
    const duesNow = Math.max(0, unpaid - lossTotal);

    for (const entry of lines) {
      let line = entry;
      let record = existing.find((r) => r.sourceKey === line.key);
      // Challans logged before the bill (by the check or by hand) are what the
      // bill's challan amount pays for: charge them, and only open a
      // closing-bill record for whatever is left over.
      if (line.key === 'allStateChallan') {
        const BILLED = `bill:${line.key}`;
        const already = existing.filter((r) => r.type === 'challan' && !r.companyLiability
          && (r.sourceKey === BILLED || (!record && !r.sourceKey && r.source !== 'closing_bill')));
        let rest = line.amount;
        for (const r of already) {
          const take = Math.min(r.actualCost || r.estimatedCost || r.customerCharged || 0, rest);
          if (take <= 0 && r.sourceKey !== BILLED) continue;
          rest -= take;
          const share = Math.min(take, covered);
          covered -= share;
          const before = { charged: r.customerCharged, recovered: r.recoveredTotal };
          r.sourceKey = BILLED;
          r.customerCharged = take;
          if (!r.userId) r.userId = idOf(booking.userId);
          r.recoveries = [...r.recoveries.filter((x) => !x.auto), ...(share > 0 ? [{
            amount: share, source: 'customer', mode: 'booking', date: bill.closedAt || new Date(), auto: true,
            note: 'Covered by the customer\'s booking payments (including any security deposit)',
          }] : [])];
          r.markModified('recoveries');
          await r.validate();
          if (before.charged !== r.customerCharged || before.recovered !== r.recoveredTotal) {
            addHistory(r, 'Updated from closing bill', admin, `Charged on the closing bill: ${fmt(take)}`);
          }
          await r.save();
        }
        line = { ...line, amount: rest };
      }
      // A damage record raised earlier by AI dent detection (or by hand for
      // this booking) is the same incident — attach the charge to it rather
      // than opening a second damage record.
      if (!record && line.type === 'damage') {
        record = existing.find((r) => r.type === 'damage' && !r.sourceKey);
      }

      if (line.amount <= 0) {
        // Charge removed on a re-close. Drop the record only if nobody has
        // worked on it; otherwise keep it and just clear the auto recovery.
        if (record && record.sourceKey === line.key) {
          const manual = record.recoveries.some((r) => !r.auto) || (record.writeOff?.amount || 0) > 0;
          record.recoveries = record.recoveries.filter((r) => !r.auto);
          record.customerCharged = 0;
          if (!manual && record.source === 'closing_bill') {
            record.isDeleted = true;
            addHistory(record, 'Removed', admin, `${line.label} was removed from the closing bill`);
          } else {
            addHistory(record, 'Charge removed', admin, `${line.label} was removed from the closing bill`);
          }
          await record.save();
        }
        continue;
      }

      const share = Math.min(line.amount, covered);
      covered -= share;

      const autoRecoveries = share > 0 ? [{
        amount: share,
        source: 'customer',
        mode: 'booking',
        date: bill.closedAt || new Date(),
        auto: true,
        note: 'Covered by the customer\'s booking payments (including any security deposit)',
      }] : [];

      if (!record) {
        await create({
          type: line.type,
          source: 'closing_bill',
          sourceKey: line.key,
          ...vehicleFields,
          userId: idOf(booking.userId),
          incidentDate,
          description: line.label,
          estimatedCost: line.amount,
          customerCharged: line.amount,
          recoveries: autoRecoveries,
        }, admin, 'Created from closing bill', `${line.label}: ${fmt(line.amount)}`);
        continue;
      }

      const before = { charged: record.customerCharged, recovered: record.recoveredTotal };
      // Keep the estimate tracking the charge until someone sets a real
      // estimate of their own (i.e. while the two still agree).
      if (!record.estimatedCost || record.estimatedCost === record.customerCharged) {
        record.estimatedCost = line.amount;
      }
      record.customerCharged = line.amount;
      record.sourceKey = line.key;
      if (!record.userId) record.userId = idOf(booking.userId);
      record.recoveries = [...record.recoveries.filter((r) => !r.auto), ...autoRecoveries];
      record.markModified('recoveries');
      await record.validate();
      if (before.charged !== record.customerCharged || before.recovered !== record.recoveredTotal) {
        addHistory(record, 'Updated from closing bill', admin,
          `Charged ${fmt(line.amount)}; covered by booking payments ${fmt(share)}`);
      }
      await record.save();
    }

    // ── Unpaid dues (everything unpaid that isn't a damage/challan line) ──
    const duesDays = unpaidDuesAfterDays();
    let dues = existing.find((r) => r.sourceKey === DUES_KEY);
    // Someone may have logged this unpaid balance by hand already: take that
    // record over instead of counting the same money twice. Only while money
    // is owed, so a hand-made record is never removed by this.
    if (!dues && duesNow > 0) {
      dues = existing.find((r) => r.type === 'unpaid_dues' && !r.sourceKey);
      if (dues) {
        dues.sourceKey = DUES_KEY;
        if (!dues.userId) dues.userId = idOf(booking.userId);
        addHistory(dues, 'Linked to closing bill', admin,
          `Logged by hand for ${fmt(dues.customerCharged || dues.estimatedCost || 0)}; now follows the booking's balance`);
        await dues.save();
      }
    }
    const overdue = duesDays !== null && Date.now() >= new Date(bill.closedAt).getTime() + duesDays * DAY_MS;
    if (!dues && overdue && duesNow > 0) {
      await create({
        type: 'unpaid_dues',
        source: 'closing_bill',
        sourceKey: DUES_KEY,
        ...vehicleFields,
        userId: idOf(booking.userId),
        incidentDate: bill.closedAt,
        description: duesDays > 0
          ? `Closing bill balance unpaid for ${duesDays}+ days (rent, extra km, late fee or other charges)`
          : 'Closing bill balance still to be collected (rent, extra km, late fee or other charges)',
        estimatedCost: duesNow,
        customerCharged: duesNow,
      }, admin, 'Flagged as unpaid dues', duesDays > 0
        ? `${fmt(duesNow)} still owed ${duesDays}+ days after the booking was closed`
        : `${fmt(duesNow)} owed on the closing bill`);
    } else if (dues) {
      // Re-closing the bill changes what was owed; otherwise the flagged
      // amount stays fixed and payments show up as recoveries.
      const reclosed = new Date(bill.closedAt) > new Date(dues.createdAt);
      const cost = reclosed ? duesNow : Math.max(dues.customerCharged || 0, duesNow);
      const paid = Math.max(0, cost - duesNow);
      // Settled at the counter soon after the bill was saved, with nobody having
      // worked on the record: it was never a real chase, so it just goes away
      // instead of landing in "Total Collected".
      const touched = dues.recoveries.some((r) => !r.auto) || (dues.writeOff?.amount || 0) > 0 || (dues.reminders?.length || 0) > 0;
      const settledQuickly = duesNow <= 0 && !touched && Date.now() - new Date(dues.createdAt).getTime() < DAY_MS;
      if (cost <= 0 || settledQuickly) {
        const manual = touched;
        dues.recoveries = dues.recoveries.filter((r) => !r.auto);
        dues.customerCharged = 0;
        if (!manual) dues.isDeleted = true;
        addHistory(dues, manual ? 'Dues cleared' : 'Removed', admin, settledQuickly ? 'Paid within a day of the closing bill' : 'Nothing is owed on the closing bill any more');
        await dues.save();
      } else {
        const before = { charged: dues.customerCharged, recovered: dues.recoveredTotal };
        dues.estimatedCost = cost;
        dues.customerCharged = cost;
        dues.recoveries = [
          ...dues.recoveries.filter((r) => !r.auto),
          ...(paid > 0 ? [{
            amount: paid, source: 'customer', mode: 'booking', date: new Date(), auto: true,
            note: 'Paid against the booking after it was flagged',
          }] : []),
        ];
        dues.markModified('recoveries');
        await dues.validate();
        if (before.charged !== dues.customerCharged || before.recovered !== dues.recoveredTotal) {
          addHistory(dues, 'Updated from closing bill', admin, `Owed ${fmt(cost)}; paid so far ${fmt(paid)}`);
        }
        await dues.save();
      }
    }
  } catch (err) {
    console.error('lossService.syncBill error:', err);
  }
};

// Daily: closed bookings (cars and Tempos) whose balance has been unpaid past
// the grace period get an "Unpaid Dues" record. Bookings that already have one
// are kept up to date by the payment hooks, so they're skipped here.
const SWEEP_LOOKBACK_DAYS = 400;
const sweepUnpaidDues = async () => {
  const days = unpaidDuesAfterDays();
  if (days === null) return { skipped: 'disabled (UNPAID_DUES_AFTER_DAYS=off)' };
  const TempoBooking = require('../models/TempoBooking');
  const now = Date.now();
  const closedBefore = new Date(now - days * DAY_MS);
  const closedAfter = new Date(now - SWEEP_LOOKBACK_DAYS * DAY_MS);
  const base = {
    isDeleted: { $ne: true },
    'closingBill.settlementAmount': { $gt: 0 },
    'closingBill.closedAt': { $lte: closedBefore, $gte: closedAfter },
  };
  const totals = { flagged: 0 };
  for (const [Model, field, kind] of [[Booking, 'bookingId', 'car'], [TempoBooking, 'tempoBookingId', 'tempo']]) {
    const have = await LossRecord.distinct(field, { sourceKey: DUES_KEY, isDeleted: { $ne: true } });
    const rows = await Model.find({ ...base, _id: { $nin: have } }).sort({ 'closingBill.closedAt': 1 }).limit(300);
    for (const b of rows) {
      const before = await LossRecord.countDocuments({ [field]: b._id, sourceKey: DUES_KEY });
      await syncBill(b, kind, null);
      if (!before && await LossRecord.exists({ [field]: b._id, sourceKey: DUES_KEY, isDeleted: { $ne: true } })) totals.flagged += 1;
    }
  }
  return totals;
};

const syncFromClosingBill = async (bookingOrId, admin) => {
  const booking = bookingOrId && bookingOrId.closingBill !== undefined
    ? bookingOrId
    : await Booking.findById(bookingOrId).catch(() => null);
  return syncBill(booking, 'car', admin);
};

const syncFromTempoClosingBill = async (bookingOrId, admin) => {
  const TempoBooking = require('../models/TempoBooking');
  const booking = bookingOrId && bookingOrId.closingBill !== undefined
    ? bookingOrId
    : await TempoBooking.findById(bookingOrId).catch(() => null);
  return syncBill(booking, 'tempo', admin);
};

// ─── AI dent detection ───────────────────────────────────────────────────────
// New damage found → open a damage record (cost unknown yet) with the return
// photos attached, unless this booking already has a damage record.
const createFromDentDetection = async (booking, admin, kind = 'car') => {
  try {
    const tempo = kind === 'tempo';
    const linkField = tempo ? 'tempoBookingId' : 'bookingId';
    const result = booking?.dentDetectionResult;
    if (!booking || !result?.newDamageFound) return;

    const already = await LossRecord.exists({ [linkField]: booking._id, type: 'damage', isDeleted: { $ne: true } });
    if (already) return;

    const media = await BookingMedia.find({ [linkField]: booking._id, type: { $in: ['return_photos', 'damage_photos'] } }).lean();
    const mediaUrls = media.flatMap((m) => m.urls || []);
    const parts = (result.damages || [])
      .map((d) => [d.location, d.type, d.severity && `(${d.severity})`].filter(Boolean).join(' '))
      .filter(Boolean);
    const description = [
      'New damage found by AI dent detection.',
      parts.length ? `Parts: ${parts.join('; ')}.` : '',
      result.summary || '',
    ].filter(Boolean).join(' ');

    await create({
      type: 'damage',
      source: 'dent_detection',
      ...(tempo
        ? { vehicleType: 'tempo', tempoId: idOf(booking.tempoId), tempoBookingId: booking._id }
        : { vehicleType: 'car', carId: idOf(booking.carId), bookingId: booking._id, cityId: idOf(booking.cityId) }),
      userId: idOf(booking.userId),
      incidentDate: booking.endTime || new Date(),
      description,
      estimatedCost: 0,
      mediaUrls,
    }, admin, 'Created from AI dent detection', `${result.damageCount || parts.length || 0} new damage point(s)`);
  } catch (err) {
    console.error('lossService.createFromDentDetection error:', err);
  }
};

// ─── Challans ────────────────────────────────────────────────────────────────
// Same idea for a Tempo Traveller: the Tempo booking that had it on that date.
const findTempoBookingAt = async (tempoId, when) => {
  const TempoBooking = require('../models/TempoBooking');
  const candidates = await TempoBooking.find({
    tempoId,
    isDeleted: { $ne: true },
    status: { $in: ['confirmed', 'active', 'completed'] },
    startTime: { $lte: when },
  })
    .sort({ startTime: -1 })
    .limit(5)
    .select('userId tempoId startTime endTime closingBill.actualReturnTime')
    .lean();
  return candidates.find((b) => {
    const end = b.closingBill?.actualReturnTime || b.endTime;
    return end && new Date(end) >= when;
  }) || null;
};

// The booking that had this car when the challan was issued. A booking's
// window runs from pickup to the actual return (or the scheduled end if the
// actual return wasn't recorded).
const findBookingAt = async (carId, when) => {
  const candidates = await Booking.find({
    carId,
    isDeleted: { $ne: true },
    status: { $in: ['confirmed', 'active', 'completed'] },
    startTime: { $lte: when },
  })
    .sort({ startTime: -1 })
    .limit(5)
    .select('userId cityId carId startTime endTime closingBill.actualReturnTime')
    .lean();
  return candidates.find((b) => {
    const end = b.closingBill?.actualReturnTime || b.endTime;
    return end && new Date(end) >= when;
  }) || null;
};

const isPending = (status) => (status || '').toLowerCase() === 'pending';

// Turn the unpaid challans from one challan check into loss records — each
// challan number only ever once. Returns counts for the caller to report.
// `vehicle` is a Car, or a TempoTraveller when kind === 'tempo'.
const processChallanCheck = async (vehicle, challanCheck, admin, kind = 'car') => {
  const car = vehicle;
  const tempo = kind === 'tempo';
  const counts = { created: 0, linked: 0, skipped: 0 };
  try {
    if (!car || !Array.isArray(challanCheck?.challans)) return counts;
    const linkField = tempo ? 'tempoBookingId' : 'bookingId';

    for (const c of challanCheck.challans) {
      const challanNumber = (c.challanNumber || '').trim();
      // Paid/disposed challans are already settled by someone; only an unpaid
      // challan is money the business still has to find.
      if (!challanNumber || !isPending(c.status) || !c.challanDate || isNaN(new Date(c.challanDate))) {
        counts.skipped += 1;
        continue;
      }
      if (await LossRecord.exists({ $or: [{ 'challan.challanNumber': challanNumber }, { 'coveredChallans.number': challanNumber }] })) {
        counts.skipped += 1;
        continue;
      }

      const when = new Date(c.challanDate);
      const booking = tempo ? await findTempoBookingAt(car._id, when) : await findBookingAt(car._id, when);
      const challan = {
        challanNumber,
        challanDate: when,
        offence: c.offense || undefined,
        location: c.location || undefined,
        challanStatus: c.status || undefined,
        timeKnown: c.timeKnown,
      };

      // If the closing bill already charged challans for this booking and
      // that record isn't tied to a specific challan yet, this challan is
      // most likely the one that was charged — attach it there.
      // While the challans found still fit inside what the bill charged, they
      // are counted in that record rather than each getting a new one.
      const amount = Math.max(0, Number(c.amount) || 0);
      if (booking) {
        const onBooking = { [linkField]: booking._id, type: 'challan', isDeleted: { $ne: true } };
        const closingRecord = await LossRecord.findOne({ ...onBooking, sourceKey: 'allStateChallan' });
        if (closingRecord) {
          const first = !closingRecord.challan?.challanNumber && !closingRecord.coveredChallans.length;
          const used = closingRecord.coveredChallans.reduce((s, x) => s + (x.amount || 0), 0);
          if (first || used + amount <= closingRecord.customerCharged) {
            if (!closingRecord.challan?.challanNumber) closingRecord.challan = challan;
            closingRecord.coveredChallans.push({ number: challanNumber, amount });
            addHistory(closingRecord, 'Challan linked', admin, `Challan ${challanNumber} (${fmt(amount)}) matched to this booking`);
            await closingRecord.save();
            counts.linked += 1;
            continue;
          }
        }
        // Logged by hand without a number, for the same amount: same challan.
        const byHand = await LossRecord.findOne({
          ...onBooking, source: 'manual', estimatedCost: amount, 'challan.challanNumber': { $exists: false },
        });
        if (byHand) {
          byHand.challan = challan;
          addHistory(byHand, 'Challan linked', admin, `Challan ${challanNumber} (${fmt(amount)}) matched to this record`);
          await byHand.save();
          counts.linked += 1;
          continue;
        }
      }

      try {
        await create({
          type: 'challan',
          source: 'challan_check',
          ...(tempo
            ? { vehicleType: 'tempo', tempoId: car._id, tempoBookingId: booking?._id }
            : { vehicleType: 'car', carId: car._id, bookingId: booking?._id, cityId: booking?.cityId || car.cityId }),
          userId: booking?.userId,
          companyLiability: !booking,
          incidentDate: when,
          description: [
            c.offense || 'Traffic challan',
            c.location ? `at ${c.location}` : '',
            booking ? '' : '— no booking was active on this date',
          ].filter(Boolean).join(' '),
          estimatedCost: amount,
          challan,
        }, admin, 'Created from challan check',
        booking ? `Matched to the booking active on ${when.toDateString()}` : 'No matching booking — company liability');
        counts.created += 1;
      } catch (err) {
        if (err?.code === 11000) { counts.skipped += 1; continue; } // created concurrently
        throw err;
      }
    }
  } catch (err) {
    console.error('lossService.processChallanCheck error:', err);
  }
  return counts;
};

// ─── Repair bills (Car Maintenance) ──────────────────────────────────────────
// Re-totals a loss's linked repair bills. The total becomes the actual cost
// unless someone typed an actual cost of their own.
const recomputeRepairCost = async (lossId, admin, note) => {
  const MaintenanceLog = require('../models/MaintenanceLog');
  const record = await LossRecord.findById(lossId);
  if (!record || record.isDeleted) return null;
  const logs = await MaintenanceLog.find({ lossRecordId: record._id }).select('amount').lean();
  record.maintenanceLogIds = logs.map((l) => l._id);
  const total = logs.reduce((s, l) => s + (l.amount || 0), 0);
  const derived = record.actualCostFromBills || record.actualCost === undefined || record.actualCost === null;
  if (derived) {
    const before = record.cost();
    record.actualCost = logs.length ? total : undefined;
    record.actualCostFromBills = logs.length > 0;
    if (record.cost() !== before) addHistory(record, 'Repair cost updated', admin, `${note ? `${note}; ` : ''}actual cost ${fmt(record.cost())}`);
  } else if (note) {
    addHistory(record, 'Repair bill linked', admin, `${note} (actual cost was entered by hand, left as is)`);
  }
  await record.save();
  return record;
};

// Points a repair bill at a loss (or at none), re-totalling both losses.
const linkRepairBill = async (log, lossId, admin) => {
  const previous = log.lossRecordId ? String(log.lossRecordId) : null;
  const next = lossId ? String(lossId) : null;
  if (previous === next) {
    if (next) await recomputeRepairCost(next, admin);
    return;
  }
  log.lossRecordId = next || undefined;
  await log.save();
  const label = `${log.category} bill ${fmt(log.amount)}`;
  if (previous) await recomputeRepairCost(previous, admin, `${label} unlinked`);
  if (next) await recomputeRepairCost(next, admin, `${label} linked`);
};

// ─── Insurance claims ────────────────────────────────────────────────────────
// Keeps the loss record's insurance recovery equal to the claim's payout:
// one recovery per claim, present only while the claim is paid.
const syncClaimRecovery = async (claim, admin) => {
  const record = await LossRecord.findById(claim.lossRecordId);
  if (!record) return null;
  const before = record.recoveries.find((r) => String(r.claimId) === String(claim._id));
  const paid = claim.status === 'paid' && (claim.paidAmount || 0) > 0;
  record.recoveries = record.recoveries.filter((r) => String(r.claimId) !== String(claim._id));
  if (paid) {
    record.recoveries.push({
      amount: Math.round(claim.paidAmount),
      source: 'insurance',
      mode: 'insurance',
      date: claim.paidDate || new Date(),
      note: `Insurance claim ${claim.claimNumber || ''}`.trim(),
      claimId: claim._id,
      recordedBy: admin?._id,
    });
  }
  const changed = (before?.amount || 0) !== (paid ? Math.round(claim.paidAmount) : 0);
  if (changed) {
    addHistory(record, paid ? 'Insurance payout recorded' : 'Insurance payout removed', admin,
      paid ? `${fmt(claim.paidAmount)} from claim ${claim.claimNumber || ''}`.trim() : `Claim ${claim.claimNumber || ''} is no longer paid`.trim());
  }
  await record.save();
  return record;
};

// goes in AISENSY_LOSS_REMINDER_CAMPAIGN. Template variables, in order:
//   {{1}} customer name  {{2}} amount due  {{3}} what it is for  {{4}} booking ID
// Days after a loss is recorded on which the scheduled reminders go out
// (LOSS_REMINDER_DAYS="3,7,15" by default).
const reminderScheduleDays = () => {
  const days = String(process.env.LOSS_REMINDER_DAYS || '3,7,15')
    .split(',').map((d) => Number(d.trim())).filter((d) => Number.isFinite(d) && d >= 0);
  return days.length ? days : [3, 7, 15];
};
const reminderCampaign = () => (process.env.AISENSY_LOSS_REMINDER_CAMPAIGN || '').trim();
const remindersConfigured = () => !!reminderCampaign();
// The campaigns only let admins send a reminder with one click. The daily
// scheduled run is a separate switch (LOSS_REMINDER_AUTO=true) and stays off.
const scheduledRemindersOn = () => String(process.env.LOSS_REMINDER_AUTO || '').trim().toLowerCase() === 'true';

// Reads after "towards …" in the template, same wording as the WhatsApp
// message the admin screens open.
const typeWords = {
  damage: 'vehicle damage', accident: 'accident damage', challan: 'a traffic challan', unpaid_dues: 'pending dues',
  fuel_shortfall: 'fuel shortfall', theft: 'missing vehicle items', chargeback: 'a disputed payment', other: 'pending charges',
};

const reminderReason = (record) => {
  const base = typeWords[record.type] || 'pending charges';
  return record.challan?.challanNumber ? `${base} (challan no. ${record.challan.challanNumber})` : base;
};

const usableMobile = (m) => !!m && !String(m).startsWith('google_') && String(m).replace(/\D/g, '').length >= 10;

// ─── Booked By (the team member who made the booking) ────────────────────────
// A second, internal recipient: the person who made the booking is told that
// their customer still owes money, so they can follow up. Needs the member's
// mobile in Team Management and its own AiSensy template/campaign:
//   {{1}} team member  {{2}} customer name  {{3}} customer mobile
//   {{4}} amount due   {{5}} what it is for  {{6}} booking ID
const staffReminderCampaign = () => (process.env.AISENSY_LOSS_STAFF_REMINDER_CAMPAIGN || '').trim();
const staffRemindersConfigured = () => !!staffReminderCampaign();

// The team member behind a booking's free-text "Booked By" (names and aliases).
const bookedByMember = async (name) => {
  const clean = String(name || '').trim();
  if (!clean) return null;
  const TeamMember = require('../models/TeamMember');
  const { buildMemberIndex, normalizeName } = require('../utils/bookedBy');
  const members = await TeamMember.find({ isDeleted: { $ne: true } }).lean();
  return buildMemberIndex(members).get(normalizeName(clean)) || null;
};

const customerReminder = async (record, admin, auto) => {
  const { sendTemplateMessage } = require('./whatsapp');
  if (!remindersConfigured()) return { to: 'customer', success: false, error: 'WhatsApp reminder template is not set up (AISENSY_LOSS_REMINDER_CAMPAIGN)' };
  if (!usableMobile(record.userId.mobile)) return { to: 'customer', success: false, error: 'Customer has no mobile number' };
  const bookingRef = record.bookingId?.bookingId || record.tempoBookingId?.bookingId || '-';
  const result = await sendTemplateMessage(record.userId.mobile, reminderCampaign(), [
    record.userId.name || 'Customer',
    Math.round(record.outstanding).toLocaleString('en-IN'),
    reminderReason(record),
    bookingRef,
  ]);
  const ok = !!result?.success;
  const error = ok ? undefined : String(result?.error || result?.reason || 'Send failed');
  record.reminders.push({ at: new Date(), auto, by: admin?._id, amount: record.outstanding, success: ok, error, to: 'customer', recipientName: record.userId.name });
  addHistory(record, ok ? 'WhatsApp reminder sent' : 'WhatsApp reminder failed', admin,
    `${auto ? 'Scheduled' : 'Manual'} reminder for ${fmt(record.outstanding)}${ok ? '' : ` — ${error}`}`);
  // `retryable`: the send itself failed (e.g. the AiSensy template/campaign
  // is wrong), as opposed to a problem with the record.
  return ok ? { to: 'customer', success: true } : { to: 'customer', success: false, retryable: true, error };
};

const bookedByReminder = async (record, admin, auto) => {
  const { sendTemplateMessage } = require('./whatsapp');
  const name = String(record.bookingId?.bookedBy || '').trim();
  if (!name) return { to: 'booked_by', success: false, skipped: true, error: 'This booking has no "Booked By"' };
  const member = await bookedByMember(name);
  if (!member) return { to: 'booked_by', success: false, skipped: true, error: `"${name}" is not on the team list` };
  if (!usableMobile(member.mobile)) return { to: 'booked_by', success: false, skipped: true, error: `${member.name} has no mobile number — add it in Team Management` };
  if (!staffRemindersConfigured()) return { to: 'booked_by', success: false, skipped: true, error: 'The team reminder template is not set up (AISENSY_LOSS_STAFF_REMINDER_CAMPAIGN)' };
  const bookingRef = record.bookingId?.bookingId || '-';
  const result = await sendTemplateMessage(member.mobile, staffReminderCampaign(), [
    member.name,
    record.userId.name || 'Customer',
    record.userId.mobile || '-',
    Math.round(record.outstanding).toLocaleString('en-IN'),
    reminderReason(record),
    bookingRef,
  ]);
  const ok = !!result?.success;
  const error = ok ? undefined : String(result?.error || result?.reason || 'Send failed');
  record.reminders.push({ at: new Date(), auto, by: admin?._id, amount: record.outstanding, success: ok, error, to: 'booked_by', recipientName: member.name });
  addHistory(record, ok ? 'Reminder sent to Booked By' : 'Reminder to Booked By failed', admin,
    `${member.name}: ${auto ? 'scheduled' : 'manual'} follow-up for ${fmt(record.outstanding)} (${record.userId.name || 'customer'})${ok ? '' : ` — ${error}`}`);
  return ok ? { to: 'booked_by', success: true } : { to: 'booked_by', success: false, error };
};

// Sends reminder(s) for a loss record. `recipients` is any of 'customer' and
// 'booked_by' (default: customer only, as before). The customer is messaged
// first; if that send fails, the Booked By copy is held back so a retry
// doesn't tell them twice. Returns { success, error, retryable, results }:
// success = at least one recipient was reached; `retryable` only describes
// the customer send (the scheduled job gives its reminder slot back on it).
const sendReminder = async (recordOrId, admin, auto = false, { recipients = ['customer'] } = {}) => {
  const record = await LossRecord.findById(idOf(recordOrId))
    .populate('userId', 'name mobile')
    .populate('bookingId', 'bookingId bookedBy')
    .populate('tempoBookingId', 'bookingId');
  if (!record || record.isDeleted) return { success: false, error: 'Loss record not found' };
  if (record.companyLiability || !record.userId) return { success: false, error: 'No customer to remind' };
  if (LossRecord.needsMatchCheck(record)) return { success: false, error: 'Confirm that this challan belongs to this customer first (open the record)' };
  if (record.outstanding <= 0) return { success: false, error: 'Nothing is outstanding' };

  const wanted = new Set(recipients);
  const results = [];
  if (wanted.has('customer')) results.push(await customerReminder(record, admin, auto));
  const customerFailed = results.some((r) => r.to === 'customer' && !r.success);
  if (wanted.has('booked_by') && !(customerFailed && results[0]?.retryable)) {
    results.push(await bookedByReminder(record, admin, auto));
  }
  if (!results.length) return { success: false, error: 'Choose who to remind' };
  await record.save();

  const reached = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  return {
    success: reached.length > 0,
    // One recipient: the plain reason. Several: say which one each reason is about.
    error: reached.length ? undefined : failed.map((r) => (results.length > 1 ? `${r.to === 'booked_by' ? 'Booked By' : 'Customer'}: ${r.error}` : r.error)).join(' · '),
    retryable: results.find((r) => r.to === 'customer')?.retryable || false,
    results,
  };
};

// ─── One reminder for everything a customer owes ─────────────────────────────
// The Recovery Queue's row button: a single message with the total. It uses
// the same templates, so what it is for and the booking IDs stay on one line.
const plural = { 'vehicle damage': 'vehicle damage charges', 'accident damage': 'accident damage charges', 'a traffic challan': 'traffic challans', 'pending dues': 'pending dues' };

const combinedReason = (records) => {
  if (records.length === 1) return reminderReason(records[0]);
  const counts = new Map();
  records.forEach((r) => {
    const word = typeWords[r.type] || 'pending charges';
    counts.set(word, (counts.get(word) || 0) + 1);
  });
  const parts = [...counts].map(([word, n]) => (n > 1 ? `${n} ${plural[word] || word}` : word));
  return `${records.length} pending items: ${parts.join(', ')}`;
};

const bookingRefs = (records) => {
  const ids = [...new Set(records.map((r) => r.bookingId?.bookingId || r.tempoBookingId?.bookingId).filter(Boolean))];
  if (!ids.length) return '-';
  return ids.length > 3 ? `${ids.slice(0, 3).join(', ')} and ${ids.length - 3} more` : ids.join(', ');
};

const sum = (records) => records.reduce((t, r) => t + r.outstanding, 0);
const inr = (n) => Math.round(n).toLocaleString('en-IN');

// Everything the customer owes, split into what may be asked for and the
// challans an admin hasn't confirmed yet, plus who booked each part.
const customerDues = async (userId) => {
  const records = await LossRecord.find({
    isDeleted: { $ne: true }, userId, companyLiability: { $ne: true },
    outstanding: { $gt: 0 }, status: { $in: ['open', 'recovering'] },
  })
    .populate('userId', 'name mobile')
    .populate('bookingId', 'bookingId bookedBy')
    .populate('tempoBookingId', 'bookingId')
    .sort({ incidentDate: 1, _id: 1 });
  const ready = records.filter((r) => !LossRecord.needsMatchCheck(r));
  const held = records.filter((r) => LossRecord.needsMatchCheck(r));

  const byMember = new Map();
  for (const r of ready) {
    const name = String(r.bookingId?.bookedBy || '').trim();
    if (!name) continue;
    const member = await bookedByMember(name);
    const key = member ? String(member._id) : name.toLowerCase();
    if (!byMember.has(key)) byMember.set(key, { name: member?.name || name, onTeam: !!member, mobile: member?.mobile || '', records: [] });
    byMember.get(key).records.push(r);
  }
  return { records, ready, held, user: records[0]?.userId || null, members: [...byMember.values()] };
};

const combinedCustomerText = (user, ready) => [
  `Hello${user?.name ? ` ${user.name.trim()}` : ''},`,
  '',
  `This is a reminder from Veekay Cabs. An amount of Rs. ${inr(sum(ready))} is pending towards ${combinedReason(ready)}. Booking reference: ${bookingRefs(ready)}.`,
  '',
  'Please clear it at the earliest. Reply to this message if you need the payment link or have any questions.',
  '',
  'Thank you,',
  'Veekay Cabs',
].join('\n');

const combinedStaffText = (user, member) => [
  `Hello ${member.name},`,
  '',
  `Payment follow-up needed: ${user?.name || 'Customer'} (${user?.mobile || '-'}) has Rs. ${inr(sum(member.records))} pending towards ${combinedReason(member.records)}. Booking reference: ${bookingRefs(member.records)}.`,
  '',
  'Please follow up with the customer and update the record once it is collected.',
  '',
  'Thank you,',
  'Veekay Cabs',
].join('\n');

const previewCustomerReminder = async (userId) => {
  const { records, ready, held, user, members } = await customerDues(userId);
  if (!records.length) return null;
  return {
    name: user?.name || 'Customer',
    mobile: usableMobile(user?.mobile) ? user.mobile : '',
    total: sum(ready),
    count: ready.length,
    heldCount: held.length,
    heldTotal: sum(held),
    message: ready.length ? combinedCustomerText(user, ready) : '',
    bookedBy: members.map((m) => ({
      name: m.name, onTeam: m.onTeam, mobile: m.mobile, total: sum(m.records), count: m.records.length,
      message: combinedStaffText(user, m),
    })),
  };
};

const sendCustomerReminder = async (userId, admin, { recipients = ['customer'] } = {}) => {
  const { sendTemplateMessage } = require('./whatsapp');
  const { ready, held, user, members } = await customerDues(userId);
  if (!ready.length) {
    return { success: false, error: held.length ? 'Confirm that these challans belong to this customer first' : 'Nothing is outstanding' };
  }

  const log = (records, to, recipientName, ok, error) => records.forEach((r) => {
    r.reminders.push({ at: new Date(), auto: false, by: admin?._id, amount: r.outstanding, success: ok, error, to, recipientName });
    addHistory(r, ok ? 'Combined WhatsApp reminder sent' : 'Combined WhatsApp reminder failed', admin,
      `${to === 'customer' ? 'Customer' : recipientName}: part of one reminder for ${fmt(sum(records))} (${records.length} items)${ok ? '' : ` — ${error}`}`);
  });
  const deliver = async (to, records, name, mobile, campaign, params) => {
    const result = await sendTemplateMessage(mobile, campaign, params);
    const ok = !!result?.success;
    const error = ok ? undefined : String(result?.error || result?.reason || 'Send failed');
    log(records, to, name, ok, error);
    return { to, name, success: ok, error };
  };

  const results = [];
  if (recipients.includes('customer')) {
    if (!remindersConfigured()) results.push({ to: 'customer', success: false, error: 'WhatsApp reminder template is not set up (AISENSY_LOSS_REMINDER_CAMPAIGN)' });
    else if (!usableMobile(user.mobile)) results.push({ to: 'customer', success: false, error: 'Customer has no valid mobile number' });
    else results.push(await deliver('customer', ready, user.name, user.mobile, reminderCampaign(),
      [user.name || 'Customer', inr(sum(ready)), combinedReason(ready), bookingRefs(ready)]));
  }
  // As for a single record: if the customer send itself failed, hold the team
  // copies back so a retry doesn't tell them twice.
  const customerSendFailed = results.some((r) => r.to === 'customer' && !r.success && r.name !== undefined);
  if (recipients.includes('booked_by') && !customerSendFailed && staffRemindersConfigured()) {
    for (const m of members.filter((x) => usableMobile(x.mobile))) {
      results.push(await deliver('booked_by', m.records, m.name, m.mobile, staffReminderCampaign(),
        [m.name, user.name || 'Customer', user.mobile || '-', inr(sum(m.records)), combinedReason(m.records), bookingRefs(m.records)]));
    }
  }
  if (!results.length) return { success: false, error: 'Nobody could be messaged' };
  await Promise.all(ready.map((r) => (r.isModified() ? r.save() : null)));

  const reached = results.filter((r) => r.success);
  return { success: reached.length > 0, error: reached.length ? undefined : results.map((r) => r.error).join(' · '), results };
};

// Daily job: the next scheduled reminder for every open, customer-owed record
// that has reached its day. Returns how many were sent.
const runScheduledReminders = async () => {
  if (!scheduledRemindersOn()) return { sent: 0, skipped: 0 };
  if (!remindersConfigured()) return { sent: 0, skipped: 'not configured' };
  const now = Date.now();
  let sent = 0;
  // One reminder per record per run, and always the LATEST step that's due:
  // a record that's already past several steps (e.g. reminders were switched
  // on late) gets a single reminder and skips the rest, instead of one a day.
  // Steps are walked from last to first so the latest due step wins.
  const touched = new Set();
  const schedule = reminderScheduleDays();
  let failedInARow = 0;
  for (let n = schedule.length - 1; n >= 0; n -= 1) {
    const due = new Date(now - schedule[n] * DAY_MS);
    const candidates = await LossRecord.find({
      isDeleted: { $ne: true },
      companyLiability: { $ne: true },
      userId: { $ne: null },
      outstanding: { $gt: 0 },
      status: { $in: ['open', 'recovering'] },
      autoReminderCount: { $lt: n + 1 },
      createdAt: { $lte: due },
      $nor: [LossRecord.UNVERIFIED_MATCH], // never auto-message an unconfirmed challan match
    }).select('_id autoReminderCount').limit(200).lean();
    for (const c of candidates) {
      if (touched.has(String(c._id))) continue;
      touched.add(String(c._id));
      // Claim this step first; another process may have taken it.
      const claimed = await LossRecord.findOneAndUpdate(
        { _id: c._id, autoReminderCount: c.autoReminderCount },
        { $set: { autoReminderCount: n + 1 } },
      );
      if (!claimed) continue;
      // Scheduled reminders go to the customer only; the Booked By is messaged by an admin.
      const r = await sendReminder(c._id, null, true);
      if (r.success) {
        sent += 1;
        failedInARow = 0;
      } else if (r.retryable) {
        // A failed send mustn't use up the step — give it back so tomorrow's
        // run tries again. Three failures in a row almost always mean the
        // template/campaign is wrong, so stop instead of hammering.
        await LossRecord.updateOne({ _id: c._id, autoReminderCount: n + 1 }, { $set: { autoReminderCount: c.autoReminderCount } });
        failedInARow += 1;
        if (failedInARow >= 3) return { sent, skipped: 'stopped after 3 failed sends in a row — check the AiSensy template and campaign name' };
      }
    }
  }
  return { sent };
};

// ─── Challan ↔ customer evidence ─────────────────────────────────────────────
// What an admin needs to judge whether a date-matched challan really belongs
// to that booking, with anything that makes the match doubtful.
const NEAR_HANDOVER_MS = 6 * 60 * 60 * 1000;
const matchEvidence = async (record) => {
  const tempo = record.vehicleType === 'tempo';
  const Model = tempo ? require('../models/TempoBooking') : Booking;
  const bookingId = idOf(tempo ? record.tempoBookingId : record.bookingId);
  const at = record.challan?.challanDate || record.incidentDate;
  if (!bookingId || !at) return null;
  const b = await Model.findById(bookingId)
    .select('bookingId status startTime endTime closingBill.actualReturnTime pickupCondition.recordedAt returnCondition.recordedAt')
    .lean();
  if (!b) return null;
  const actual = b.closingBill?.actualReturnTime;
  const from = b.startTime;
  const to = actual || b.endTime;
  const t = new Date(at).getTime();
  const warnings = [];
  if (record.challan?.timeKnown === false) warnings.push('The challan data has only a date, not the time of day.');
  if (t < new Date(from).getTime() || t > new Date(to).getTime()) warnings.push('The challan time is outside this booking.');
  else {
    if (t - new Date(from).getTime() < NEAR_HANDOVER_MS) warnings.push('The challan is within 6 hours of pickup — check when the vehicle was actually handed over.');
    if (new Date(to).getTime() - t < NEAR_HANDOVER_MS) warnings.push('The challan is within 6 hours of return — check when the vehicle actually came back.');
  }
  if (!actual) warnings.push('The actual return time was never recorded; the scheduled end is being used.');
  if (b.status !== 'completed') warnings.push(`The booking is still "${b.status}", not completed.`);
  if (b.pickupCondition?.recordedAt && new Date(b.pickupCondition.recordedAt).getTime() > t) warnings.push('The pickup check was recorded after the challan time.');
  if (b.returnCondition?.recordedAt && new Date(b.returnCondition.recordedAt).getTime() < t) warnings.push('The return check was recorded before the challan time.');
  const others = await Model.countDocuments({
    _id: { $ne: b._id }, [tempo ? 'tempoId' : 'carId']: idOf(tempo ? record.tempoId : record.carId),
    isDeleted: { $ne: true }, status: { $in: ['confirmed', 'active', 'completed'] },
    startTime: { $lte: new Date(t) }, endTime: { $gte: new Date(t) },
  });
  if (others) warnings.push(`${others} other booking(s) of this vehicle also cover the challan time.`);
  return {
    challanTime: at, timeKnown: record.challan?.timeKnown !== false, bookingCode: b.bookingId,
    from, to, toIsActual: !!actual,
    pickupRecordedAt: b.pickupCondition?.recordedAt || null, returnRecordedAt: b.returnCondition?.recordedAt || null,
    warnings,
  };
};

module.exports = {
  staffRemindersConfigured,
  bookedByMember,
  matchEvidence,
  findTempoBookingAt,
  sweepUnpaidDues,
  unpaidDuesAfterDays,
  recomputeRepairCost,
  linkRepairBill,
  syncClaimRecovery,
  sendReminder,
  previewCustomerReminder,
  sendCustomerReminder,
  runScheduledReminders,
  remindersConfigured,
  scheduledRemindersOn,
  reminderScheduleDays,
  addHistory,
  create,
  generateLossId,
  syncFromClosingBill,
  syncFromTempoClosingBill,
  createFromDentDetection,
  processChallanCheck,
  findBookingAt,
};
