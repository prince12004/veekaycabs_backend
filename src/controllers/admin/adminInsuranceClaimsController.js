const mongoose = require('mongoose');
const InsuranceClaim = require('../../models/InsuranceClaim');
const LossRecord = require('../../models/LossRecord');
const Car = require('../../models/Car');
const lossService = require('../../services/lossService');
const { getFileUrl } = require('../../middleware/upload');

const { CLAIM_STATUSES } = InsuranceClaim;
const isId = (v) => mongoose.isValidObjectId(v);
const fmt = (n) => `Rs. ${Math.round(n || 0).toLocaleString('en-IN')}`;
const STATUS_LABEL = { filed: 'Filed', survey: 'Survey', approved: 'Approved', rejected: 'Rejected', paid: 'Paid' };

const POPULATE = [
  { path: 'carId', select: 'name registrationNo' },
  { path: 'tempoId', select: 'name registrationNo' },
  { path: 'lossRecordId', select: 'lossId type status incidentDate estimatedCost actualCost outstanding' },
];

const money = (v) => {
  if (v === undefined || v === null || v === '') return { value: undefined };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return { error: true };
  return { value: Math.round(n) };
};

// Applies editable fields; returns an error string or null.
const applyFields = (claim, body) => {
  for (const f of ['claimNumber', 'insurer', 'policyNumber', 'surveyorName', 'surveyorPhone', 'notes', 'rejectionReason']) {
    if (body[f] !== undefined) claim[f] = String(body[f]).slice(0, 500);
  }
  for (const [f, label] of [['claimedAmount', 'Claimed amount'], ['approvedAmount', 'Approved amount'], ['paidAmount', 'Paid amount']]) {
    if (body[f] !== undefined) {
      const m = money(body[f]);
      if (m.error) return `${label} must be 0 or more`;
      claim[f] = m.value;
    }
  }
  for (const f of ['filedDate', 'paidDate']) {
    if (body[f] !== undefined && body[f] !== '') {
      const d = new Date(body[f]);
      if (isNaN(d)) return 'Invalid date';
      claim[f] = d;
    }
  }
  if (body.status !== undefined) {
    if (!CLAIM_STATUSES.includes(body.status)) return 'Invalid claim status';
    claim.status = body.status;
  }
  if (claim.status === 'paid') {
    if (!(claim.paidAmount > 0)) return 'Enter the amount the insurer paid';
    if (!claim.paidDate) claim.paidDate = new Date();
  }
  if (claim.status === 'rejected' && !String(claim.rejectionReason || '').trim()) return 'Give the rejection reason';
  return null;
};

const history = (claim, admin, action, details) =>
  claim.history.push({ action, byName: admin?.name || 'System', at: new Date(), details });

// ─── GET /api/admin/losses/claims ────────────────────────────────────────────
const listClaims = async (req, res) => {
  try {
    const filter = {};
    const statuses = String(req.query.status || '').split(',').filter((s) => CLAIM_STATUSES.includes(s));
    if (statuses.length) filter.status = { $in: statuses };
    const rows = await InsuranceClaim.find(filter).populate(POPULATE).sort({ filedDate: -1 }).limit(500).lean();
    const totals = rows.reduce((t, c) => {
      t.claimed += c.claimedAmount || 0;
      t.approved += c.status === 'rejected' ? 0 : (c.approvedAmount || 0);
      t.paid += c.status === 'paid' ? (c.paidAmount || 0) : 0;
      if (!['paid', 'rejected'].includes(c.status)) t.pending += 1;
      return t;
    }, { claimed: 0, approved: 0, paid: 0, pending: 0 });
    return res.json({ success: true, data: rows, totals });
  } catch (error) {
    console.error('admin claims list error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load insurance claims' });
  }
};

// ─── GET /api/admin/losses/claims/by-loss/:lossId ────────────────────────────
// The claim for one loss (null if none), plus insurer details from the car's
// RC to pre-fill a new claim.
const getClaimForLoss = async (req, res) => {
  try {
    if (!isId(req.params.lossId)) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const loss = await LossRecord.findById(req.params.lossId).select('carId vehicleType').lean();
    if (!loss) return res.status(404).json({ success: false, message: 'Loss record not found' });
    const claim = await InsuranceClaim.findOne({ lossRecordId: loss._id }).lean();
    let prefill = null;
    if (!claim && loss.carId) {
      const car = await Car.findById(loss.carId).select('rcVerification.insuranceCompany rcVerification.insurancePolicyNumber').lean();
      prefill = {
        insurer: car?.rcVerification?.insuranceCompany || '',
        policyNumber: car?.rcVerification?.insurancePolicyNumber || '',
      };
    }
    return res.json({ success: true, data: claim, prefill });
  } catch (error) {
    console.error('admin claims getForLoss error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load claim' });
  }
};

// ─── POST /api/admin/losses/claims ───────────────────────────────────────────
const createClaim = async (req, res) => {
  try {
    const { lossRecordId } = req.body;
    if (!isId(lossRecordId)) return res.status(400).json({ success: false, message: 'Select a loss record' });
    const loss = await LossRecord.findOne({ _id: lossRecordId, isDeleted: { $ne: true } }).select('vehicleType carId tempoId');
    if (!loss) return res.status(404).json({ success: false, message: 'Loss record not found' });
    if (await InsuranceClaim.exists({ lossRecordId })) {
      return res.status(400).json({ success: false, message: 'This loss already has an insurance claim' });
    }
    const claim = new InsuranceClaim({
      lossRecordId, vehicleType: loss.vehicleType || 'car', carId: loss.carId, tempoId: loss.tempoId, createdBy: req.admin._id,
    });
    const err = applyFields(claim, req.body);
    if (err) return res.status(400).json({ success: false, message: err });
    claim.documents = (req.files || []).map(getFileUrl).filter(Boolean);
    history(claim, req.admin, 'Claim filed', `${STATUS_LABEL[claim.status]}${claim.claimedAmount ? ` · claimed ${fmt(claim.claimedAmount)}` : ''}`);
    await claim.save();
    await lossService.syncClaimRecovery(claim, req.admin);

    const loss2 = await LossRecord.findById(lossRecordId);
    lossService.addHistory(loss2, 'Insurance claim filed', req.admin, claim.claimNumber ? `Claim ${claim.claimNumber}` : undefined);
    await loss2.save();
    return res.status(201).json({ success: true, data: claim });
  } catch (error) {
    console.error('admin claims create error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create claim' });
  }
};

// ─── PUT /api/admin/losses/claims/:id ────────────────────────────────────────
const updateClaim = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Claim not found' });
    const claim = await InsuranceClaim.findById(req.params.id);
    if (!claim) return res.status(404).json({ success: false, message: 'Claim not found' });
    const before = { status: claim.status, paid: claim.paidAmount, approved: claim.approvedAmount };
    const err = applyFields(claim, req.body);
    if (err) return res.status(400).json({ success: false, message: err });
    const added = (req.files || []).map(getFileUrl).filter(Boolean);
    if (added.length) claim.documents.push(...added);

    const changes = [];
    if (before.status !== claim.status) changes.push(`${STATUS_LABEL[before.status]} → ${STATUS_LABEL[claim.status]}`);
    if ((before.approved || 0) !== (claim.approvedAmount || 0)) changes.push(`approved ${fmt(claim.approvedAmount)}`);
    if ((before.paid || 0) !== (claim.paidAmount || 0)) changes.push(`paid ${fmt(claim.paidAmount)}`);
    if (added.length) changes.push(`${added.length} document(s) added`);
    history(claim, req.admin, 'Updated', changes.join('; ') || 'Details updated');
    await claim.save();
    await lossService.syncClaimRecovery(claim, req.admin);
    return res.json({ success: true, data: claim });
  } catch (error) {
    console.error('admin claims update error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update claim' });
  }
};

// ─── DELETE /api/admin/losses/claims/:id (super admin) ───────────────────────
const deleteClaim = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ success: false, message: 'Claim not found' });
    const claim = await InsuranceClaim.findById(req.params.id);
    if (!claim) return res.status(404).json({ success: false, message: 'Claim not found' });
    // Take its payout back off the loss before removing it.
    claim.status = 'filed';
    claim.paidAmount = 0;
    await lossService.syncClaimRecovery(claim, req.admin);
    await claim.deleteOne();
    const loss = await LossRecord.findById(claim.lossRecordId);
    if (loss) {
      lossService.addHistory(loss, 'Insurance claim deleted', req.admin, claim.claimNumber ? `Claim ${claim.claimNumber}` : undefined);
      await loss.save();
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('admin claims delete error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete claim' });
  }
};

module.exports = { listClaims, getClaimForLoss, createClaim, updateClaim, deleteClaim };
