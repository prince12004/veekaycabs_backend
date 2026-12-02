const MaintenanceLog = require('../../models/MaintenanceLog');
const Car = require('../../models/Car');
const LossRecord = require('../../models/LossRecord');
const lossService = require('../../services/lossService');

// Optional Loss Management link sent with a maintenance entry:
// undefined = leave as is, '' = unlink, an id = link to that loss.
const resolveLossLink = async (lossRecordId, carId) => {
  if (lossRecordId === undefined) return { skip: true };
  if (lossRecordId === '' || lossRecordId === null) return { id: null };
  const loss = await LossRecord.findOne({ _id: lossRecordId, isDeleted: { $ne: true } }).select('carId').lean();
  if (!loss) return { error: 'Loss record not found' };
  if (String(loss.carId) !== String(carId)) return { error: 'That loss record is for a different car' };
  return { id: loss._id };
};

// GET /api/admin/maintenance?carId=&category=&month=YYYY-MM&page=&limit=
const getAll = async (req, res) => {
  try {
    const { carId, category, month, page = 1, limit = 20 } = req.query;
    const filter = {};
    if (carId) filter.carId = carId;
    if (category) filter.category = category;
    if (month) {
      const [y, m] = month.split('-').map(Number);
      const start = new Date(y, m - 1, 1);
      const end = new Date(y, m, 1);
      filter.date = { $gte: start, $lt: end };
    }

    const [total, logs, totalSpentResult, byCategoryResult] = await Promise.all([
      MaintenanceLog.countDocuments(filter),
      MaintenanceLog.find(filter)
        .populate('carId', 'name registrationNo')
        .sort({ date: -1 })
        .skip((parseInt(page) - 1) * parseInt(limit))
        .limit(parseInt(limit))
        .lean(),
      MaintenanceLog.aggregate([{ $match: filter }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
      MaintenanceLog.aggregate([
        { $match: filter },
        { $group: { _id: '$category', total: { $sum: '$amount' }, count: { $sum: 1 } } },
        { $sort: { total: -1 } },
      ]),
    ]);

    return res.json({
      success: true,
      data: logs,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / parseInt(limit)),
      totalSpent: totalSpentResult[0]?.total || 0,
      byCategory: byCategoryResult.map((c) => ({ category: c._id, total: c.total, count: c.count })),
    });
  } catch (error) {
    console.error('admin getMaintenanceLogs error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch maintenance logs' });
  }
};

// GET /api/admin/maintenance/by-car?month=YYYY-MM — total spent & entry count per car, for the maintenance car-picker
const getTotalsByCar = async (req, res) => {
  try {
    const { month } = req.query;
    const match = {};
    if (month) {
      const [y, m] = month.split('-').map(Number);
      match.date = { $gte: new Date(y, m - 1, 1), $lt: new Date(y, m, 1) };
    }

    const [totals, overallResult] = await Promise.all([
      MaintenanceLog.aggregate([
        { $match: match },
        { $group: { _id: '$carId', total: { $sum: '$amount' }, count: { $sum: 1 }, lastDate: { $max: '$date' } } },
      ]),
      MaintenanceLog.aggregate([{ $match: match }, { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }]),
    ]);

    return res.json({
      success: true,
      data: totals.map((t) => ({ carId: t._id, total: t.total, count: t.count, lastDate: t.lastDate })),
      overallTotal: overallResult[0]?.total || 0,
      overallCount: overallResult[0]?.count || 0,
    });
  } catch (error) {
    console.error('admin getMaintenanceTotalsByCar error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch maintenance totals' });
  }
};

// POST /api/admin/maintenance
const create = async (req, res) => {
  try {
    const { carId, category, amount, odometer, remark, date } = req.body;
    if (!carId || !amount) {
      return res.status(400).json({ success: false, message: 'carId and amount are required' });
    }

    const car = await Car.findById(carId);
    if (!car) return res.status(404).json({ success: false, message: 'Car not found' });
    const link = await resolveLossLink(req.body.lossRecordId, carId);
    if (link.error) return res.status(400).json({ success: false, message: link.error });

    const log = await MaintenanceLog.create({
      carId,
      category: category || 'Other',
      amount,
      odometer: odometer || undefined,
      remark,
      date: date || new Date(),
    });

    if (!link.skip && link.id) await lossService.linkRepairBill(log, link.id, req.admin);

    // Keep the car's odometer in sync if this entry reports a newer reading
    if (odometer && odometer > (car.odometer || 0)) {
      car.odometer = odometer;
      await car.save();
    }

    const populated = await MaintenanceLog.findById(log._id).populate('carId', 'name registrationNo');
    return res.status(201).json({ success: true, data: populated });
  } catch (error) {
    console.error('admin createMaintenanceLog error:', error);
    return res.status(500).json({ success: false, message: 'Failed to add maintenance entry' });
  }
};

// PUT /api/admin/maintenance/:id
const update = async (req, res) => {
  try {
    const allowedFields = ['category', 'amount', 'odometer', 'remark', 'date'];
    const updates = {};
    allowedFields.forEach((field) => {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    });

    const existing = await MaintenanceLog.findById(req.params.id).select('carId').lean();
    if (!existing) return res.status(404).json({ success: false, message: 'Entry not found' });
    const link = await resolveLossLink(req.body.lossRecordId, existing.carId);
    if (link.error) return res.status(400).json({ success: false, message: link.error });

    const log = await MaintenanceLog.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    if (!log) return res.status(404).json({ success: false, message: 'Entry not found' });
    // Re-link (or just re-total, if the amount changed) the loss it pays for.
    if (!link.skip) await lossService.linkRepairBill(log, link.id, req.admin);
    else if (log.lossRecordId && updates.amount !== undefined) await lossService.recomputeRepairCost(log.lossRecordId, req.admin, 'Repair bill amount changed');

    const populated = await MaintenanceLog.findById(log._id).populate('carId', 'name registrationNo');
    return res.json({ success: true, data: populated });
  } catch (error) {
    console.error('admin updateMaintenanceLog error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update maintenance entry' });
  }
};

// DELETE /api/admin/maintenance/:id
const remove = async (req, res) => {
  try {
    const log = await MaintenanceLog.findByIdAndDelete(req.params.id);
    if (!log) return res.status(404).json({ success: false, message: 'Entry not found' });
    if (log.lossRecordId) await lossService.recomputeRepairCost(log.lossRecordId, req.admin, `${log.category} bill deleted`);
    return res.json({ success: true, message: 'Maintenance entry deleted' });
  } catch (error) {
    console.error('admin deleteMaintenanceLog error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete maintenance entry' });
  }
};

module.exports = { getAll, getTotalsByCar, create, update, remove };
