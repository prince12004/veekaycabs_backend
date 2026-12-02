const mongoose = require('mongoose');

const TempoBookingSchema = new mongoose.Schema({
  bookingId: { type: String, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  tempoId: { type: mongoose.Schema.Types.ObjectId, ref: 'TempoTraveller', required: true },
  tripType: { type: String, enum: ['round_trip', 'local'], required: true },
  pickupCity: { type: String, required: true },
  pickupLocation: { type: String },
  destination: { type: String, required: true },
  startTime: { type: Date, required: true },
  endTime: { type: Date, required: true },
  totalDays: { type: Number, required: true },
  passengers: { type: Number, default: 1 },
  baseFare: { type: Number, required: true },
  gst: { type: Number, default: 0 },
  totalAmount: { type: Number, required: true },
  tokenAmount: { type: Number, required: true },
  balanceDue: { type: Number, required: true },
  securityDeposit: { type: Number, default: 0 },
  amountPaid: { type: Number, default: 0 },
  paymentMode: {
    type: String,
    enum: ['online', 'offline_cash', 'offline_qr'],
    default: 'online',
  },
  razorpayOrderId: { type: String },
  razorpayPaymentId: { type: String },
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'active', 'completed', 'cancelled'],
    default: 'pending',
  },
  carReceived: { type: Boolean, default: false },
  isOffline: { type: Boolean, default: false },
  cancellationReason: { type: String },
  cancelledAt: { type: Date },
  refundAmount: { type: Number, default: 0 },
  notes: { type: String },
  // Final settlement when the Tempo comes back — same idea as a car
  // booking's closing bill. Damage/challan/fine lines feed the Loss Register.
  closingBill: {
    startingMeter: { type: Number },
    closingMeter: { type: Number },
    totalKms: { type: Number },
    kmsLimit: { type: Number },
    extraKms: { type: Number },
    extraKmRate: { type: Number },
    extraKmCharges: { type: Number, default: 0 },
    actualReturnTime: { type: Date },
    lateHours: { type: Number, default: 0 },
    lateHourRate: { type: Number, default: 0 },
    lateCharges: { type: Number, default: 0 },
    tripFare: { type: Number, default: 0 },          // fare for the trip itself, excl. deposit
    tollCharges: { type: Number, default: 0 },
    parkingCharges: { type: Number, default: 0 },
    allStateChallan: { type: Number, default: 0 },
    overspeedingFine: { type: Number, default: 0 },
    fuelCharges: { type: Number, default: 0 },
    damageCharges: { type: Number, default: 0 },
    cleaningCharges: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    totalCharges: { type: Number },
    advancePaid: { type: Number },
    settlementAmount: { type: Number },              // + customer owes, − refund owed
    notes: { type: String },
    closedAt: { type: Date },
    closedBy: {
      id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
      name: { type: String },
    },
    refundPaid: { type: Boolean, default: false },
    refundPaidAt: { type: Date },
    billPdfUrl: { type: String },
    billSentAt: { type: Date },
  },
  dentDetectionResult: {
    newDamageFound: { type: Boolean },
    damageCount: { type: Number },
    damages: [{ location: { type: String }, type: { type: String }, severity: { type: String }, description: { type: String } }],
    partsChecked: [{
      part: { type: String },
      pickupStatus: { type: String, enum: ['ok', 'minor_mark', 'damaged', 'not_visible'] },
      returnStatus: { type: String, enum: ['ok', 'minor_mark', 'damaged', 'not_visible'] },
      newDamage: { type: Boolean, default: false },
      lowConfidence: { type: Boolean, default: false },
      note: { type: String },
    }],
    summary: { type: String },
    confidenceNote: { type: String },
    analyzedAt: { type: Date },
    model: { type: String },
  },
  isDeleted: { type: Boolean, default: false }, // soft-delete — admin "Delete" hides from lists, never wipes the record
}, { timestamps: true });

TempoBookingSchema.pre('save', async function (next) {
  if (!this.bookingId) {
    const prefix = 'TT';
    const ts = Date.now().toString().slice(-6);
    const rand = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    this.bookingId = `${prefix}${ts}${rand}`;
  }
  next();
});

TempoBookingSchema.index({ userId: 1, status: 1 });
TempoBookingSchema.index({ tempoId: 1, startTime: 1, endTime: 1 });
TempoBookingSchema.index({ status: 1, createdAt: -1 });  // admin listing
TempoBookingSchema.index({ createdAt: -1 });

module.exports = mongoose.model('TempoBooking', TempoBookingSchema);
