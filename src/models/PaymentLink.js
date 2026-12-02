const mongoose = require('mongoose');

// A Razorpay payment link sent to a customer. What a paid link settles is
// fixed when it's created (`target`), so a payment is recorded exactly once
// and in exactly one place — see services/paymentLinkService.js:
//   booking / tempo_booking → a payment on that booking (closed bookings: the
//                             closing-bill settlement moves, and the Loss
//                             Register re-syncs from it)
//   loss                    → a recovery on that loss record
//   none                    → just a collected payment, nothing else changes
const PaymentLinkSchema = new mongoose.Schema({
  target: { type: String, enum: ['booking', 'tempo_booking', 'loss', 'none'], default: 'none' },
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
  tempoBookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'TempoBooking' },
  lossRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'LossRecord' },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  customerName: { type: String, trim: true },
  customerMobile: { type: String, trim: true },
  customerEmail: { type: String, trim: true },

  razorpayLinkId: { type: String, index: true, sparse: true },
  amount: { type: Number, required: true },
  purpose: { type: String, required: true },
  link: { type: String },
  status: {
    type: String,
    enum: ['created', 'paid', 'expired', 'cancelled'],
    default: 'created',
  },
  expiresAt: { type: Date },
  paidAt: { type: Date },
  amountPaid: { type: Number },
  razorpayPaymentId: { type: String },
  cancelledAt: { type: Date },
  lastCheckedAt: { type: Date },
  createdBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    name: { type: String },
  },
}, { timestamps: true });

PaymentLinkSchema.index({ status: 1, createdAt: -1 });
PaymentLinkSchema.index({ lossRecordId: 1 });

module.exports = mongoose.model('PaymentLink', PaymentLinkSchema);
