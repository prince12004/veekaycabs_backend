const mongoose = require('mongoose');

// An insurance claim raised against one loss record. When the claim is paid,
// lossService.syncClaimRecovery() adds (or updates) a matching "insurance"
// recovery on that loss, so the loss's totals always include the payout.
const CLAIM_STATUSES = ['filed', 'survey', 'approved', 'rejected', 'paid'];

const ClaimHistorySchema = new mongoose.Schema({
  action: { type: String, required: true },
  byName: { type: String },
  at: { type: Date, default: Date.now },
  details: { type: String },
}, { _id: false });

const InsuranceClaimSchema = new mongoose.Schema({
  lossRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'LossRecord', required: true, unique: true },
  vehicleType: { type: String, enum: ['car', 'tempo'], default: 'car' },
  carId: { type: mongoose.Schema.Types.ObjectId, ref: 'Car' },
  tempoId: { type: mongoose.Schema.Types.ObjectId, ref: 'TempoTraveller' },

  claimNumber: { type: String, trim: true },
  insurer: { type: String, trim: true },
  policyNumber: { type: String, trim: true },
  surveyorName: { type: String, trim: true },
  surveyorPhone: { type: String, trim: true },

  filedDate: { type: Date, default: Date.now },
  claimedAmount: { type: Number, default: 0, min: 0 },
  approvedAmount: { type: Number, min: 0 },
  paidAmount: { type: Number, min: 0 },
  paidDate: { type: Date },
  status: { type: String, enum: CLAIM_STATUSES, default: 'filed' },
  rejectionReason: { type: String, trim: true },
  notes: { type: String, trim: true },

  documents: [String],
  history: [ClaimHistorySchema],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
}, { timestamps: true });

InsuranceClaimSchema.index({ status: 1, filedDate: -1 });

const InsuranceClaim = mongoose.model('InsuranceClaim', InsuranceClaimSchema);
InsuranceClaim.CLAIM_STATUSES = CLAIM_STATUSES;
module.exports = InsuranceClaim;
