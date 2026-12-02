const mongoose = require('mongoose');

const BookingMediaSchema = new mongoose.Schema({
  // Exactly one of these: a car booking, or a Tempo Traveller booking.
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
  tempoBookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'TempoBooking' },
  type: {
    type: String,
    enum: ['pickup_photos', 'return_photos', 'damage_photos'],
    required: true,
  },
  urls: [String],
  uploadedBy: { type: String, enum: ['admin', 'user'] },
  notes: { type: String },
  uploadedAt: { type: Date, default: Date.now },
}, { timestamps: true });

BookingMediaSchema.index({ tempoBookingId: 1 });

module.exports = mongoose.model('BookingMedia', BookingMediaSchema);
