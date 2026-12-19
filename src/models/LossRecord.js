const mongoose = require('mongoose');

const LOSS_TYPES = ['damage', 'accident', 'challan', 'unpaid_dues', 'fuel_shortfall', 'theft', 'chargeback', 'other'];
const LOSS_SOURCES = ['manual', 'closing_bill', 'dent_detection', 'challan_check', 'razorpay_dispute'];
const LOSS_STATUSES = ['open', 'recovering', 'recovered', 'partially_recovered', 'written_off'];
const RECOVERY_SOURCES = ['deposit', 'customer', 'insurance', 'other'];
const RECOVERY_MODES = ['booking', 'upi', 'cash', 'bank', 'insurance', 'payment_link', 'other'];

const RecoverySchema = new mongoose.Schema({
  amount: { type: Number, required: true, min: 0 },
  source: { type: String, enum: RECOVERY_SOURCES, required: true },
  mode: { type: String, enum: RECOVERY_MODES, default: 'upi' },
  date: { type: Date, default: Date.now },
  screenshotUrl: { type: String },
  note: { type: String, trim: true },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  // true = derived from the booking's own payments by lossService and
  // re-computed on every sync; admins can't edit or delete these.
  auto: { type: Boolean, default: false },
  // Set when the recovery is an insurance claim's payout — kept in step with
  // the claim (changing or un-paying the claim updates/removes it).
  claimId: { type: mongoose.Schema.Types.ObjectId, ref: 'InsuranceClaim' },
  // Set when the recovery is a paid Razorpay payment link.
  paymentLinkId: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentLink' },
}, { timestamps: true });

const ReminderSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  auto: { type: Boolean, default: false },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  amount: { type: Number },
  success: { type: Boolean },
  error: { type: String },
  // Who it went to: the customer, or the team member who made the booking.
  to: { type: String, enum: ['customer', 'booked_by'], default: 'customer' },
  recipientName: { type: String },
}, { _id: false });

const HistorySchema = new mongoose.Schema({
  action: { type: String, required: true },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  byName: { type: String },
  at: { type: Date, default: Date.now },
  details: { type: String },
}, { _id: false });

const LossRecordSchema = new mongoose.Schema({
  lossId: { type: String, unique: true },
  type: { type: String, enum: LOSS_TYPES, required: true },
  source: { type: String, enum: LOSS_SOURCES, default: 'manual' },
  // Which closing-bill line an auto record mirrors (damageCharges,
  // allStateChallan, overspeedingFine) — lets a re-close update the same
  // record instead of creating a duplicate.
  sourceKey: { type: String },

  // Cars and Tempo Travellers are separate collections, as are their bookings.
  vehicleType: { type: String, enum: ['car', 'tempo'], default: 'car' },
  carId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Car',
    // A chargeback can arrive for a payment that can't be tied to a vehicle.
    required: function requireCar() { return this.vehicleType !== 'tempo' && this.type !== 'chargeback'; },
  },
  tempoId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'TempoTraveller',
    required: function requireTempo() { return this.vehicleType === 'tempo'; },
  },
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
  tempoBookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'TempoBooking' },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  cityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City' },
  // true when no customer can be held responsible (e.g. a challan dated
  // while the car wasn't on any booking).
  companyLiability: { type: Boolean, default: false },

  incidentDate: { type: Date, required: true, default: Date.now },
  description: { type: String, trim: true },

  estimatedCost: { type: Number, default: 0, min: 0 },
  actualCost: { type: Number, min: 0 }, // unset until the real bill is known
  maintenanceLogIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'MaintenanceLog' }],
  // true = actualCost is the sum of the linked repair bills and is kept in
  // step with them; false = someone typed the actual cost themselves.
  actualCostFromBills: { type: Boolean, default: false },
  customerCharged: { type: Number, default: 0, min: 0 },

  recoveries: [RecoverySchema],
  recoveredTotal: { type: Number, default: 0 },

  writeOff: {
    amount: { type: Number, default: 0 },
    reason: { type: String, trim: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    at: { type: Date },
  },

  netLoss: { type: Number, default: 0 },
  outstanding: { type: Number, default: 0 },
  status: { type: String, enum: LOSS_STATUSES, default: 'open' },

  // Challans already counted inside this closing-bill charge, so the nightly
  // check doesn't open a second record for them.
  coveredChallans: [{ _id: false, number: String, amount: Number }],
  challan: {
    challanNumber: { type: String, trim: true },
    challanDate: { type: Date },
    offence: { type: String },
    location: { type: String },
    challanStatus: { type: String },
    timeKnown: { type: Boolean }, // false = the challan data had only a date
    // A challan is tied to a customer by date alone, so an admin confirms it
    // before anyone is asked for money.
    matchVerifiedAt: { type: Date },
    matchVerifiedBy: { type: String },
  },

  // Razorpay dispute behind a chargeback record.
  dispute: {
    disputeId: { type: String, trim: true },
    paymentId: { type: String, trim: true },
    reasonCode: { type: String },
    respondBy: { type: Date },
    phase: { type: String },
    status: { type: String },
  },

  mediaUrls: [String],
  // WhatsApp payment reminders sent to the customer (auto = by the daily job).
  reminders: [ReminderSchema],
  // How many scheduled (auto) reminders have gone out — the daily job claims
  // the next one by incrementing this atomically, so two server processes
  // can never send the same reminder twice.
  autoReminderCount: { type: Number, default: 0 },
  history: [HistorySchema],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  isDeleted: { type: Boolean, default: false },
}, { timestamps: true });

LossRecordSchema.methods.cost = function cost() {
  return this.actualCost !== undefined && this.actualCost !== null ? this.actualCost : (this.estimatedCost || 0);
};

LossRecordSchema.pre('validate', function derive(next) {
  const cost = this.cost();
  const recovered = (this.recoveries || []).reduce((s, r) => s + (r.amount || 0), 0);
  const writtenOff = this.writeOff?.amount || 0;

  this.recoveredTotal = recovered;
  // A write-off is still a loss — it only stops the chase.
  this.netLoss = Math.max(0, cost - recovered);
  this.outstanding = Math.max(0, cost - recovered - writtenOff);

  // A record is closed only by writing off whatever is left; whether
  // anything was recovered first decides which closed state it lands in.
  if (cost > 0 && recovered >= cost) this.status = 'recovered';
  else if (writtenOff > 0 && this.outstanding === 0) this.status = recovered > 0 ? 'partially_recovered' : 'written_off';
  else if (recovered > 0) this.status = 'recovering';
  else this.status = 'open';
  next();
});

LossRecordSchema.index({ status: 1, incidentDate: -1 });
LossRecordSchema.index({ carId: 1, incidentDate: -1 });
LossRecordSchema.index({ userId: 1 });
LossRecordSchema.index({ tempoId: 1, incidentDate: -1 });
LossRecordSchema.index({ tempoBookingId: 1 });
LossRecordSchema.index({ bookingId: 1, sourceKey: 1 });
// One record per challan number, ever.
LossRecordSchema.index(
  { 'challan.challanNumber': 1 },
  { unique: true, partialFilterExpression: { 'challan.challanNumber': { $type: 'string' } } }
);

// One record per Razorpay dispute.
LossRecordSchema.index(
  { 'dispute.disputeId': 1 },
  { unique: true, partialFilterExpression: { 'dispute.disputeId': { $type: 'string' } } }
);

const LossRecord = mongoose.model('LossRecord', LossRecordSchema);
LossRecord.LOSS_TYPES = LOSS_TYPES;
// Challan-check records pinned on a customer that nobody has confirmed yet.
LossRecord.UNVERIFIED_MATCH = Object.freeze({
  source: 'challan_check', companyLiability: { $ne: true }, userId: { $ne: null }, 'challan.matchVerifiedAt': null,
});
LossRecord.needsMatchCheck = (r) => r.source === 'challan_check' && !r.companyLiability && !!r.userId && !r.challan?.matchVerifiedAt;
LossRecord.LOSS_STATUSES = LOSS_STATUSES;
LossRecord.RECOVERY_SOURCES = RECOVERY_SOURCES;
LossRecord.RECOVERY_MODES = RECOVERY_MODES;

module.exports = LossRecord;
