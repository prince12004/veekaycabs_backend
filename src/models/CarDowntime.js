const mongoose = require('mongoose');

// One entry per period a car is off the road (deactivated). Car.inactivePeriod
// only holds the CURRENT period and is wiped on reactivation, so this is the
// history the Loss Dashboard's downtime report reads. Maintained by
// services/downtimeService.js — opened on deactivation, closed on reactivation
// (by an admin or by the scheduled-window cron).
const CarDowntimeSchema = new mongoose.Schema({
  vehicleType: { type: String, enum: ['car', 'tempo'], default: 'car' },
  carId: { type: mongoose.Schema.Types.ObjectId, ref: 'Car' },
  // A Tempo Traveller counts as off the road while it's hidden from the site.
  tempoId: { type: mongoose.Schema.Types.ObjectId, ref: 'TempoTraveller' },
  from: { type: Date, required: true },
  to: { type: Date },            // actual end; unset while the car is still off the road
  plannedTo: { type: Date },     // the "to" date the admin entered, if any
  reason: { type: String, trim: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  closedBy: { type: String },    // admin name, or 'Schedule' when the cron reactivated it
}, { timestamps: true });

CarDowntimeSchema.index({ carId: 1, from: -1 });
CarDowntimeSchema.index({ tempoId: 1, from: -1 });
CarDowntimeSchema.index({ to: 1 });

module.exports = mongoose.model('CarDowntime', CarDowntimeSchema);
