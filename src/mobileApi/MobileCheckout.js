const mongoose = require('mongoose');

const MobileCheckoutSchema = new mongoose.Schema({
  mid: { type: Number, required: true, unique: true },
  bookingRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  bookingCode: { type: String, required: true },
  netPayable: { type: Number, default: 0 },   // what the app was told (our totalAmount)
  payable: { type: Number, default: 0 },      // netPayable minus the app's 5%
  state: { type: String, enum: ['created', 'paid_reported', 'confirmed', 'failed', 'unverified'], default: 'created' },
  reportedPaidAt: Date,
  attempts: { type: Number, default: 0 },
  paymentId: String,
  paidAmount: Number,
}, { timestamps: true });

MobileCheckoutSchema.index({ state: 1, reportedPaidAt: 1 });
MobileCheckoutSchema.index({ paymentId: 1 }, { sparse: true });

const CounterSchema = new mongoose.Schema({ _id: String, seq: { type: Number, default: 1000 } });
const MobileCounter = mongoose.models.MobileCounter || mongoose.model('MobileCounter', CounterSchema);

const nextMid = async () => {
  const c = await MobileCounter.findOneAndUpdate(
    { _id: 'mobile_booking' }, { $inc: { seq: 1 } }, { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return c.seq;
};

const MobileCheckout = mongoose.models.MobileCheckout || mongoose.model('MobileCheckout', MobileCheckoutSchema);

// Find or create the numeric id for a booking (website bookings get one lazily).
const ensureMid = async (booking, extra = {}) => {
  let row = await MobileCheckout.findOne({ bookingRef: booking._id });
  if (row) return row;
  try {
    row = await MobileCheckout.create({
      mid: await nextMid(),
      bookingRef: booking._id,
      userId: booking.userId && booking.userId._id ? booking.userId._id : booking.userId,
      bookingCode: booking.bookingId,
      netPayable: booking.totalAmount,
      payable: booking.totalAmount,
      state: booking.status === 'pending' ? 'created' : 'confirmed',
      ...extra,
    });
  } catch (e) {
    if (e && e.code === 11000) return MobileCheckout.findOne({ bookingRef: booking._id });
    throw e;
  }
  return row;
};

module.exports = { MobileCheckout, ensureMid, nextMid };
