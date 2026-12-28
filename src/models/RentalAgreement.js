const mongoose = require('mongoose');

const AuditSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  action: { type: String, required: true },
  by: { type: String },        // admin name, or 'customer' / 'system'
  adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  ip: String,
  meta: mongoose.Schema.Types.Mixed,
}, { _id: false });

const RentalAgreementSchema = new mongoose.Schema({
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  agreementNo: { type: String, unique: true },
  // pending: documents missing | generated: ready | sent: link sent to the customer, awaiting approval | signed | completed
  status: { type: String, enum: ['pending', 'generated', 'sent', 'signed', 'completed'], default: 'pending' },
  templateVersion: { type: String, required: true },
  snapshot: { type: mongoose.Schema.Types.Mixed, required: true },

  signing: {
    signedAt: Date,
    signerName: String,
    consent: Boolean,
    consentText: String,
    otpVerifiedAt: Date,
    otpSkippedReason: String,
    method: { type: String, enum: ['handover_signature', 'link_approval'], default: 'handover_signature' },
    ip: String,
    userAgent: String,
    collectedBy: String,       // admin who handed the screen to the customer
    collectedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  },
  pdfHash: String,             // SHA-256 of the final signed PDF

  // Kept off normal reads: binary content and secrets.
  signatureImage: { type: Buffer, select: false },
  finalPdf: { type: Buffer, select: false },
  otp: {
    type: new mongoose.Schema({ hash: String, expiresAt: Date, attempts: { type: Number, default: 0 }, sentAt: Date }, { _id: false }),
    select: false,
  },
  downloadTokens: {
    type: [new mongoose.Schema({ hash: String, expiresAt: Date, createdAt: { type: Date, default: Date.now }, revoked: Boolean }, { _id: false })],
    select: false,
  },

  // Links the customer opens to review and approve online. Only the hash is stored.
  approvalTokens: {
    type: [new mongoose.Schema({ hash: String, expiresAt: Date, createdAt: { type: Date, default: Date.now }, revoked: Boolean, usedAt: Date }, { _id: false })],
    select: false,
  },

  sent: {
    approvalLinkAt: Date,
    approvalLinkBy: String,
    emailAt: Date,
    emailTo: String,
    whatsappLinkAt: Date,
  },
  audit: [AuditSchema],
}, { timestamps: true });

module.exports = mongoose.model('RentalAgreement', RentalAgreementSchema);
