const crypto = require('crypto');
const User = require('../../models/User');
const UserDocument = require('../../models/UserDocument');
const RentalAgreement = require('../../models/RentalAgreement');
const { getFileUrl } = require('../../middleware/upload');
const { sendOtpSms } = require('../../services/sms');
const { sendEmail } = require('../../services/email');
const { sendTemplateMessage } = require('../../services/whatsapp');
const { ensureAgreement, refreshSnapshot, renderPdf, sha256, missingDocuments, CONSENT_TEXT } = require('../../services/agreementService');

const hashOf = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const realMobile = (m) => /^[6-9]\d{9}$/.test(String(m || ''));
// `req.actor` is set by the public customer endpoints so the audit log says who really acted.
const who = (req) => req.actor || ({ by: req.admin?.name || req.admin?.email || 'admin', adminId: req.admin?._id, ip: req.ip });
const mask = (m) => (m ? `${String(m).slice(0, 2)}XXXXXX${String(m).slice(-2)}` : '');

const docView = (d) => ({
  aadhaar: { status: d?.aadhaar?.status || 'not_uploaded', front: d?.aadhaar?.front || null, back: d?.aadhaar?.back || null },
  pan: { status: d?.pan?.status || 'not_uploaded', photo: d?.pan?.photo || null },
  dl: { status: d?.dl?.status || 'not_uploaded', front: d?.dl?.front || null, back: d?.dl?.back || null },
});

const summary = (agreement, docs, booking) => ({
  _id: agreement._id,
  agreementNo: agreement.agreementNo,
  status: agreement.status,
  templateVersion: agreement.templateVersion,
  createdAt: agreement.createdAt,
  signing: agreement.signing ? {
    signedAt: agreement.signing.signedAt, signerName: agreement.signing.signerName,
    otpVerifiedAt: agreement.signing.otpVerifiedAt, otpSkippedReason: agreement.signing.otpSkippedReason,
    collectedBy: agreement.signing.collectedBy, method: agreement.signing.method,
  } : null,
  awaitingApproval: agreement.status === 'sent',
  pdfHash: agreement.pdfHash || null,
  sent: agreement.sent || {},
  audit: (agreement.audit || []).map((a) => ({ at: a.at, action: a.action, by: a.by, meta: a.meta })),
  consentText: CONSENT_TEXT,
  missingDocuments: missingDocuments(docs),
  documents: docView(docs),
  customer: {
    name: booking?.userId?.name || '', email: booking?.userId?.email || '',
    mobile: booking?.userId?.mobile || '', mobileMasked: mask(booking?.userId?.mobile), canReceiveOtp: realMobile(booking?.userId?.mobile),
  },
});

// GET /api/admin/agreements/booking/:bookingId
const getForBooking = async (req, res) => {
  try {
    const found = await ensureAgreement(req.params.bookingId);
    if (!found.applicable) return res.json({ success: true, data: { applicable: false } });
    return res.json({ success: true, data: { applicable: true, ...summary(found.agreement, found.docs, found.booking) } });
  } catch (error) {
    console.error('agreements getForBooking error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load agreement' });
  }
};

const loadFull = (id, extra = '') => RentalAgreement.findById(id).select(extra);

// GET /api/admin/agreements/:id/pdf — final PDF once signed, otherwise a draft
const getPdf = async (req, res) => {
  try {
    const agreement = await loadFull(req.params.id, '+finalPdf +signatureImage');
    if (!agreement) return res.status(404).json({ success: false, message: 'Agreement not found' });
    if (!agreement.finalPdf?.length) await refreshSnapshot(agreement);
    const buf = agreement.finalPdf?.length ? agreement.finalPdf : await renderPdf(agreement, null);
    agreement.audit.push({ action: agreement.finalPdf?.length ? 'viewed_signed_pdf' : 'viewed_draft', ...who(req) });
    await agreement.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${agreement.agreementNo}${agreement.finalPdf?.length ? '' : '-draft'}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(buf);
  } catch (error) {
    console.error('agreements getPdf error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create the PDF' });
  }
};

// POST /api/admin/agreements/:id/otp — sends a one-time password to the customer's registered mobile
const sendOtp = async (req, res) => {
  try {
    const agreement = await RentalAgreement.findById(req.params.id).select('+otp').populate({ path: 'userId', select: 'mobile' });
    if (!agreement) return res.status(404).json({ success: false, message: 'Agreement not found' });
    if (!['generated', 'sent'].includes(agreement.status)) return res.status(400).json({ success: false, message: agreement.status === 'pending' ? 'Customer documents are still missing' : 'This agreement is already signed' });
    const mobile = agreement.userId?.mobile;
    if (!realMobile(mobile)) return res.status(400).json({ success: false, message: 'This customer has no valid mobile number for an OTP' });
    if (agreement.otp?.sentAt && Date.now() - agreement.otp.sentAt < 45 * 1000) {
      return res.status(429).json({ success: false, message: 'An OTP was just sent. Wait a few seconds before asking for another.' });
    }
    const otp = String(crypto.randomInt(100000, 1000000));
    const sent = await sendOtpSms(mobile, otp);
    if (!sent.success) return res.status(502).json({ success: false, message: 'Could not send the OTP SMS. Try again.' });
    agreement.otp = { hash: hashOf(`${agreement._id}:${otp}`), expiresAt: new Date(Date.now() + 10 * 60 * 1000), attempts: 0, sentAt: new Date() };
    agreement.audit.push({ action: 'otp_sent', ...who(req), meta: { to: mask(mobile) } });
    await agreement.save();
    return res.json({ success: true, data: { sentTo: mask(mobile) } });
  } catch (error) {
    console.error('agreements sendOtp error:', error);
    return res.status(500).json({ success: false, message: 'Failed to send OTP' });
  }
};

const PNG_PREFIX = 'data:image/png;base64,';

// POST /api/admin/agreements/:id/sign { signature, consent, otp?, skipOtpReason? }
const sign = async (req, res) => {
  try {
    const { signature, consent, otp, skipOtpReason } = req.body;
    const agreement = await RentalAgreement.findById(req.params.id).select('+otp +signatureImage +finalPdf').populate({ path: 'userId', select: 'mobile name email' });
    if (!agreement) return res.status(404).json({ success: false, message: 'Agreement not found' });
    if (agreement.status === 'signed' || agreement.status === 'completed') return res.status(400).json({ success: false, message: 'This agreement is already signed' });
    if (!['generated', 'sent'].includes(agreement.status)) return res.status(400).json({ success: false, message: 'Customer documents are still missing' });
    const docs = await UserDocument.findOne({ userId: agreement.userId._id });
    if (missingDocuments(docs).length) return res.status(400).json({ success: false, message: `Missing documents: ${missingDocuments(docs).join(', ')}` });
    if (consent !== true) return res.status(400).json({ success: false, message: 'The customer must tick the agreement confirmation' });
    if (typeof signature !== 'string' || !signature.startsWith(PNG_PREFIX)) return res.status(400).json({ success: false, message: 'Signature is required' });
    const image = Buffer.from(signature.slice(PNG_PREFIX.length), 'base64');
    if (image.length < 1500 || image.length > 600 * 1024) return res.status(400).json({ success: false, message: 'Please draw a full signature' });

    let otpVerifiedAt;
    if (realMobile(agreement.userId?.mobile)) {
      const o = agreement.otp;
      if (!o?.hash || !otp) return res.status(400).json({ success: false, message: 'Enter the OTP sent to the customer\'s mobile' });
      if (o.expiresAt < new Date()) return res.status(400).json({ success: false, message: 'The OTP has expired. Send a new one.' });
      if (o.attempts >= 5) return res.status(429).json({ success: false, message: 'Too many wrong attempts. Send a new OTP.' });
      if (hashOf(`${agreement._id}:${String(otp).trim()}`) !== o.hash) {
        agreement.otp.attempts += 1;
        agreement.audit.push({ action: 'otp_failed', ...who(req) });
        await agreement.save();
        return res.status(400).json({ success: false, message: 'Wrong OTP' });
      }
      otpVerifiedAt = new Date();
    } else if (!skipOtpReason || String(skipOtpReason).trim().length < 5) {
      return res.status(400).json({ success: false, message: 'This customer has no mobile for an OTP. Write why it is being skipped.' });
    }

    await refreshSnapshot(agreement);
    const signedAt = new Date();
    agreement.signatureImage = image;
    agreement.signing = {
      signedAt, signerName: agreement.snapshot.customer.name, consent: true, consentText: CONSENT_TEXT,
      otpVerifiedAt, otpSkippedReason: otpVerifiedAt ? undefined : String(skipOtpReason).trim(),
      ip: req.ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
      collectedBy: who(req).by, collectedByAdminId: req.admin?._id,
    };
    const pdf = await renderPdf(agreement, { image, signedAt, ip: req.ip, otpVerified: !!otpVerifiedAt });
    agreement.finalPdf = pdf;
    agreement.pdfHash = sha256(pdf);
    agreement.status = 'signed';
    agreement.otp = undefined;
    agreement.audit.push({ action: 'signed', by: 'customer', adminId: req.admin?._id, ip: req.ip, meta: { collectedBy: who(req).by, otpVerified: !!otpVerifiedAt, pdfHash: agreement.pdfHash } });
    await agreement.save();

    // Best effort: the customer's email gets the signed copy straight away.
    let emailed = false;
    if (agreement.userId?.email) emailed = await emailCopy(agreement, agreement.userId.email, req).catch(() => false);
    const booking = await require('../../models/Booking').findById(agreement.bookingId).populate('userId', 'name mobile email');
    return res.json({ success: true, data: { ...summary(agreement, docs, booking), emailed } });
  } catch (error) {
    console.error('agreements sign error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save the signed agreement' });
  }
};

const emailCopy = async (agreement, to, req) => {
  const s = agreement.snapshot;
  const link = await issueLink(agreement, req);
  const result = await sendEmail({
    to,
    subject: `Your signed rental agreement — ${s.booking.bookingId}`,
    html: `<p>Hi ${s.customer.name || 'Customer'},</p><p>Thank you for choosing ${s.company.name}. Your signed rental agreement for booking <b>${s.booking.bookingId}</b> (${s.booking.car}) is attached.</p><p>You can also download it any time (valid for 30 days): <a href="${link}">${link}</a></p><p>— ${s.company.name}</p>`,
    text: `Your signed rental agreement for booking ${s.booking.bookingId} is attached. Download: ${link}`,
    attachments: [{ filename: `${agreement.agreementNo}.pdf`, content: agreement.finalPdf, type: 'application/pdf' }],
  });
  if (!result.success) return false;
  agreement.sent = { ...(agreement.sent?.toObject?.() || agreement.sent || {}), emailAt: new Date(), emailTo: to };
  agreement.status = 'completed';
  agreement.audit.push({ action: 'emailed', ...who(req), meta: { to } });
  await agreement.save();
  return true;
};

const publicBase = (req) => process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`;

// Makes an unguessable download link (only its hash is stored) valid for 30 days.
const issueLink = async (agreement, req) => {
  const token = crypto.randomBytes(32).toString('hex');
  const doc = await RentalAgreement.findById(agreement._id).select('+downloadTokens');
  doc.downloadTokens = [...(doc.downloadTokens || []).filter((t) => !t.revoked && t.expiresAt > new Date()), { hash: hashOf(token), expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) }];
  await doc.save();
  return `${publicBase(req)}/api/agreements/download/${token}`;
};

// POST /api/admin/agreements/:id/email { to? }
const email = async (req, res) => {
  try {
    const agreement = await RentalAgreement.findById(req.params.id).select('+finalPdf').populate({ path: 'userId', select: 'email' });
    if (!agreement) return res.status(404).json({ success: false, message: 'Agreement not found' });
    if (!agreement.finalPdf?.length) return res.status(400).json({ success: false, message: 'Only a signed agreement can be sent' });
    const to = String(req.body.to || agreement.userId?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ success: false, message: 'Enter the customer\'s email address' });
    const ok = await emailCopy(agreement, to, req);
    if (!ok) return res.status(502).json({ success: false, message: 'Could not send the email' });
    return res.json({ success: true, data: { to } });
  } catch (error) {
    console.error('agreements email error:', error);
    return res.status(500).json({ success: false, message: 'Failed to send the email' });
  }
};

// POST /api/admin/agreements/:id/share-link — a link for sharing on WhatsApp
const shareLink = async (req, res) => {
  try {
    const agreement = await RentalAgreement.findById(req.params.id).select('+finalPdf');
    if (!agreement) return res.status(404).json({ success: false, message: 'Agreement not found' });
    if (!agreement.finalPdf?.length) return res.status(400).json({ success: false, message: 'Only a signed agreement can be shared' });
    const url = await issueLink(agreement, req);
    agreement.sent = { ...(agreement.sent?.toObject?.() || agreement.sent || {}), whatsappLinkAt: new Date() };
    if (agreement.status === 'signed') agreement.status = 'completed';
    agreement.audit.push({ action: 'link_shared', ...who(req) });
    await agreement.save();
    return res.json({ success: true, data: { url } });
  } catch (error) {
    console.error('agreements shareLink error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create the link' });
  }
};

// POST /api/admin/agreements/:id/approval-link — gives the customer a page to review and approve online
const APPROVAL_DAYS = 7;
const sendForApproval = async (req, res) => {
  try {
    const agreement = await RentalAgreement.findById(req.params.id).select('+approvalTokens').populate({ path: 'userId', select: 'name mobile' });
    if (!agreement) return res.status(404).json({ success: false, message: 'Agreement not found' });
    const docs = await UserDocument.findOne({ userId: agreement.userId._id });
    if (['signed', 'completed'].includes(agreement.status)) return res.status(400).json({ success: false, message: 'This agreement is already signed' });
    if (missingDocuments(docs).length) return res.status(400).json({ success: false, message: `Customer documents are still missing: ${missingDocuments(docs).join(', ')}` });
    // Documents may have arrived since the draft was made.
    if (agreement.status === 'pending') agreement.audit.push({ action: 'documents_complete', by: 'system' });
    const mobile = agreement.userId?.mobile;
    if (!realMobile(mobile)) return res.status(400).json({ success: false, message: 'This customer has no valid mobile number for the OTP check. Collect the signature at handover instead.' });

    // What the customer will read is frozen now; approval is refused if the booking changes afterwards.
    await refreshSnapshot(agreement);
    const token = crypto.randomBytes(32).toString('hex');
    const live = (agreement.approvalTokens || []).filter((t) => !t.revoked && !t.usedAt).map((t) => { t.revoked = true; return t; });
    agreement.approvalTokens = [...(agreement.approvalTokens || []).filter((t) => t.usedAt), ...live, { hash: hashOf(token), expiresAt: new Date(Date.now() + APPROVAL_DAYS * 24 * 60 * 60 * 1000) }];
    agreement.status = 'sent';
    agreement.set('sent.approvalLinkAt', new Date());
    agreement.set('sent.approvalLinkBy', who(req).by);
    agreement.audit.push({ action: 'approval_link_sent', ...who(req), meta: { to: mask(mobile) } });
    await agreement.save();

    const url = `${(process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '')}/agreement/${token}`;
    const s = agreement.snapshot;
    const message = `Hello ${s.customer.name || ''}, please review and approve your Veekay Cabs rental agreement (${s.booking.bookingId}, ${s.booking.car}). Open this link, check the details and tap "Approve": ${url}`;
    // If a WhatsApp template is set up (AiSensy), send it automatically; otherwise staff send the message themselves.
    let autoSent = false;
    if (process.env.AGREEMENT_WA_TEMPLATE) {
      const r = await sendTemplateMessage(mobile, process.env.AGREEMENT_WA_TEMPLATE, [s.customer.name || 'Customer', s.booking.bookingId, url]).catch(() => ({ success: false }));
      autoSent = !!r.success;
    }
    return res.json({ success: true, data: { url, message, mobile, autoSent, expiresInDays: APPROVAL_DAYS } });
  } catch (error) {
    console.error('agreements sendForApproval error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create the approval link' });
  }
};

// GET /api/agreements/download/:token — public, but only with a valid unguessable token
const downloadByToken = async (req, res) => {
  try {
    const hash = hashOf(req.params.token || '');
    const agreement = await RentalAgreement.findOne({ 'downloadTokens.hash': hash }).select('+finalPdf +downloadTokens');
    const entry = agreement?.downloadTokens.find((t) => t.hash === hash);
    if (!agreement || !entry || entry.revoked || entry.expiresAt < new Date() || !agreement.finalPdf?.length) {
      return res.status(404).json({ success: false, message: 'This link is invalid or has expired' });
    }
    agreement.audit.push({ action: 'downloaded_by_link', by: 'customer', ip: req.ip });
    await agreement.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${agreement.agreementNo}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(agreement.finalPdf);
  } catch (error) {
    console.error('agreements download error:', error);
    return res.status(500).json({ success: false, message: 'Failed to download' });
  }
};

// ── Customer documents, collected when an offline booking is made ────────────

// GET /api/admin/agreements/customer?mobile= — what is already on file
const lookupCustomer = async (req, res) => {
  try {
    const mobile = String(req.query.mobile || '').trim();
    if (!realMobile(mobile)) return res.json({ success: true, data: { exists: false, documents: docView(null), missingDocuments: missingDocuments(null) } });
    const user = await User.findOne({ mobile }).select('name mobile email');
    const docs = user ? await UserDocument.findOne({ userId: user._id }) : null;
    return res.json({ success: true, data: { exists: !!user, userId: user?._id, name: user?.name, documents: docView(docs), missingDocuments: missingDocuments(docs) } });
  } catch (error) {
    console.error('agreements lookupCustomer error:', error);
    return res.status(500).json({ success: false, message: 'Failed to look up the customer' });
  }
};

// POST /api/admin/agreements/customer { mobile, name } — finds or creates the customer
const ensureCustomer = async (req, res) => {
  try {
    const mobile = String(req.body.mobile || '').trim();
    if (!realMobile(mobile)) return res.status(400).json({ success: false, message: 'Enter a valid 10-digit mobile number' });
    let user = await User.findOne({ mobile });
    if (!user) user = await User.create({ mobile, name: String(req.body.name || '').trim() || `Walk-in ${mobile.slice(-4)}`, isVerified: true });
    const docs = await UserDocument.findOne({ userId: user._id });
    return res.json({ success: true, data: { userId: user._id, documents: docView(docs), missingDocuments: missingDocuments(docs) } });
  } catch (error) {
    console.error('agreements ensureCustomer error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save the customer' });
  }
};

// POST /api/admin/agreements/customer/:userId/document (multipart: file, docType, side)
const uploadCustomerDocument = async (req, res) => {
  try {
    const { docType, side } = req.body;
    if (!['aadhaar', 'pan', 'dl'].includes(docType)) return res.status(400).json({ success: false, message: 'Invalid document type' });
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    // A real photo of a document is well over this size; this stops blank or placeholder images.
    if (!String(req.file.mimetype || '').startsWith('image/')) return res.status(400).json({ success: false, message: 'Upload a photo (JPG or PNG) of the document' });
    if ((req.file.size || 0) < 20 * 1024) return res.status(400).json({ success: false, message: 'This image is too small to be a clear document photo. Take a clear, full photo of the document.' });
    const user = await User.findById(req.params.userId).select('_id');
    if (!user) return res.status(404).json({ success: false, message: 'Customer not found' });
    const url = getFileUrl(req.file);
    const docs = (await UserDocument.findOne({ userId: user._id })) || new UserDocument({ userId: user._id });
    if (docType === 'pan') { docs.pan.photo = url; if (docs.pan.status === 'not_uploaded') docs.pan.status = 'pending'; }
    else if (side === 'front' || side === 'back') {
      docs[docType][side] = url;
      if (docs[docType].status === 'not_uploaded') docs[docType].status = 'pending';
    } else return res.status(400).json({ success: false, message: 'Invalid side' });
    await docs.save();
    if (user.kycStatus === 'not_submitted') await User.updateOne({ _id: user._id }, { kycStatus: 'pending' });
    return res.json({ success: true, data: { documents: docView(docs), missingDocuments: missingDocuments(docs) } });
  } catch (error) {
    console.error('agreements uploadCustomerDocument error:', error);
    return res.status(500).json({ success: false, message: 'Failed to upload the document' });
  }
};

module.exports = { emailCopy, issueLink, hashOf, realMobile, mask, getForBooking, getPdf, sendOtp, sign, email, shareLink, sendForApproval, downloadByToken, lookupCustomer, ensureCustomer, uploadCustomerDocument };
