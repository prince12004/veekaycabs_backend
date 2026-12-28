// Public (no login) endpoints behind the link a customer gets on WhatsApp:
// read the agreement, verify their mobile with an OTP, and approve it.
// Every endpoint needs the unguessable token; only its hash is stored.
const crypto = require('crypto');
const UserDocument = require('../models/UserDocument');
const RentalAgreement = require('../models/RentalAgreement');
const { sendOtpSms } = require('../services/sms');
const { sendEmail } = require('../services/email');
const { notifyAdmins } = require('../services/whatsapp');
const { renderPdf, sha256, missingDocuments, computeSnapshot, agreedPart, CONSENT_TEXT } = require('../services/agreementService');
const { emailCopy, issueLink, hashOf, realMobile, mask } = require('./admin/adminAgreementsController');

const customerActor = (req) => ({ by: 'customer (online)', ip: req.ip });
const GONE = { success: false, code: 'LINK_INVALID', message: 'This link is not valid. Please ask Veekay Cabs for a new one.' };
const EXPIRED = { success: false, code: 'LINK_EXPIRED', message: 'This link has expired. Please ask Veekay Cabs for a new one.' };

// Finds the agreement for a token. `state` says how usable the link is.
const load = async (token, extra = '') => {
  const hash = hashOf(token || '');
  const agreement = await RentalAgreement.findOne({ 'approvalTokens.hash': hash })
    .select(`+approvalTokens +otp ${extra}`)
    .populate({ path: 'userId', select: 'name mobile email' });
  const entry = agreement?.approvalTokens.find((t) => t.hash === hash);
  if (!agreement || !entry || entry.revoked) return { state: 'invalid' };
  if (entry.usedAt) return { agreement, entry, state: 'used' };
  if (entry.expiresAt < new Date()) return { agreement, entry, state: 'expired' };
  if (['signed', 'completed'].includes(agreement.status)) return { agreement, entry, state: 'closed' };
  // Back to "generated" means the booking changed and the link was cancelled.
  if (agreement.status !== 'sent') return { state: 'invalid' };
  return { agreement, entry, state: 'open' };
};

const refuse = (res, state) => {
  if (state === 'expired') return res.status(410).json(EXPIRED);
  if (state === 'closed') return res.status(409).json({ success: false, code: 'LINK_CLOSED', message: 'This agreement has already been completed.' });
  return res.status(404).json(GONE);
};

const summaryOf = (agreement) => {
  const s = agreement.snapshot;
  return {
    agreementNo: agreement.agreementNo,
    customerName: s.customer.name,
    mobileMasked: mask(agreement.userId?.mobile),
    canOtp: realMobile(agreement.userId?.mobile),
    company: { name: s.company.name, phone: s.company.phone, email: s.company.email },
    booking: {
      bookingId: s.booking.bookingId, car: s.booking.car, registrationNo: s.booking.registrationNo,
      startTime: s.booking.startTime, endTime: s.booking.endTime, duration: s.booking.duration,
      pickupLocation: s.booking.doorstepDelivery ? s.booking.deliveryAddress : s.booking.pickupLocation,
      doorstepDelivery: !!s.booking.doorstepDelivery,
    },
    charges: s.charges,
    consentText: CONSENT_TEXT,
  };
};

// GET /api/agreements/review/:token
const review = async (req, res) => {
  try {
    const { agreement, entry, state } = await load(req.params.token);
    if (state === 'invalid') return res.status(404).json(GONE);
    if (state === 'expired') return res.status(410).json(EXPIRED);
    if (state === 'used' || state === 'closed') {
      const done = agreement.status === 'signed' || agreement.status === 'completed';
      if (!done) return refuse(res, state);
      return res.json({
        success: true,
        data: { ...summaryOf(agreement), approved: true, approvedAt: agreement.signing?.signedAt, downloadUrl: await issueLink(agreement, req) },
      });
    }
    return res.json({ success: true, data: { ...summaryOf(agreement), approved: false, expiresAt: entry.expiresAt } });
  } catch (error) {
    console.error('agreement review error:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

// GET /api/agreements/review/:token/pdf — the agreement exactly as it will be approved
const reviewPdf = async (req, res) => {
  try {
    const { agreement, state } = await load(req.params.token, '+finalPdf');
    if (state === 'invalid') return res.status(404).json(GONE);
    if (state === 'expired') return res.status(410).json(EXPIRED);
    const signedAlready = agreement.finalPdf?.length;
    const buf = signedAlready ? agreement.finalPdf : await renderPdf(agreement, null);
    agreement.audit.push({ action: signedAlready ? 'viewed_signed_pdf_by_link' : 'viewed_draft_by_link', ...customerActor(req) });
    await agreement.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${agreement.agreementNo}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(buf);
  } catch (error) {
    console.error('agreement reviewPdf error:', error);
    return res.status(500).json({ success: false, message: 'Could not open the agreement' });
  }
};

// POST /api/agreements/review/:token/otp
const otp = async (req, res) => {
  try {
    const { agreement, state } = await load(req.params.token);
    if (state !== 'open') return refuse(res, state);
    const mobile = agreement.userId?.mobile;
    if (!realMobile(mobile)) return res.status(400).json({ success: false, message: 'We could not find a valid mobile number for you. Please contact Veekay Cabs.' });
    if (agreement.otp?.sentAt && Date.now() - agreement.otp.sentAt < 45 * 1000) {
      return res.status(429).json({ success: false, message: 'An OTP was just sent. Please wait a few seconds before asking again.' });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const sent = await sendOtpSms(mobile, code);
    if (!sent.success) return res.status(502).json({ success: false, message: 'Could not send the OTP. Please try again.' });
    agreement.otp = { hash: hashOf(`${agreement._id}:${code}`), expiresAt: new Date(Date.now() + 10 * 60 * 1000), attempts: 0, sentAt: new Date() };
    agreement.audit.push({ action: 'otp_sent', ...customerActor(req), meta: { to: mask(mobile) } });
    await agreement.save();
    return res.json({ success: true, data: { sentTo: mask(mobile) } });
  } catch (error) {
    console.error('agreement otp error:', error);
    return res.status(500).json({ success: false, message: 'Could not send the OTP. Please try again.' });
  }
};

const tellAdmins = async (agreement) => {
  const s = agreement.snapshot;
  const when = new Date(agreement.signing.signedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
  const text = `Rental agreement APPROVED by customer\nBooking: ${s.booking.bookingId}\nCustomer: ${s.customer.name} (${s.customer.mobile})\nCar: ${s.booking.car} ${s.booking.registrationNo}\nApproved: ${when} (IST), OTP verified\nAgreement: ${agreement.agreementNo}`;
  await notifyAdmins(text).catch((e) => console.error('agreement admin whatsapp failed:', e.message));
  const to = process.env.AGREEMENT_NOTIFY_EMAIL;
  if (to) await sendEmail({ to, subject: `Agreement approved — ${s.booking.bookingId}`, html: `<pre style="font-family:inherit">${text}</pre>`, text }).catch(() => {});
};

// POST /api/agreements/review/:token/approve { otp, consent }
const approve = async (req, res) => {
  try {
    const { agreement, entry, state } = await load(req.params.token, '+finalPdf');
    if (state === 'used') return res.status(409).json({ success: false, code: 'ALREADY_APPROVED', message: 'You have already approved this agreement.' });
    if (state !== 'open') return refuse(res, state);

    if (req.body.consent !== true) return res.status(400).json({ success: false, message: 'Please tick the box to confirm you have read the agreement.' });
    const mobile = agreement.userId?.mobile;
    if (!realMobile(mobile)) return res.status(400).json({ success: false, message: 'We could not find a valid mobile number for you. Please contact Veekay Cabs.' });
    const o = agreement.otp; const code = String(req.body.otp || '').trim();
    if (!o?.hash || !code) return res.status(400).json({ success: false, message: 'Enter the OTP sent to your mobile.' });
    if (o.expiresAt < new Date()) return res.status(400).json({ success: false, message: 'The OTP has expired. Please ask for a new one.' });
    if (o.attempts >= 5) return res.status(429).json({ success: false, message: 'Too many wrong attempts. Please ask for a new OTP.' });
    if (hashOf(`${agreement._id}:${code}`) !== o.hash) {
      agreement.otp.attempts += 1;
      agreement.audit.push({ action: 'otp_failed', ...customerActor(req) });
      await agreement.save();
      return res.status(400).json({ success: false, message: 'Wrong OTP. Please check and try again.' });
    }

    const docs = await UserDocument.findOne({ userId: agreement.userId._id });
    if (missingDocuments(docs).length) return res.status(409).json({ success: false, code: 'CHANGED', message: 'Some details are being updated by Veekay Cabs. Please ask them for a new link.' });
    // The customer must approve exactly what they read. If the booking changed since the link was sent, stop.
    const fresh = await computeSnapshot(agreement);
    if (!fresh || agreedPart(fresh) !== agreedPart(agreement.snapshot)) {
      agreement.status = 'generated';
      entry.revoked = true;
      agreement.audit.push({ action: 'approval_blocked_booking_changed', ...customerActor(req) });
      await agreement.save();
      return res.status(409).json({ success: false, code: 'CHANGED', message: 'The booking details were updated after this link was sent. Please ask Veekay Cabs for a new link.' });
    }

    const signedAt = new Date();
    agreement.signing = {
      signedAt, signerName: agreement.snapshot.customer.name, consent: true, consentText: CONSENT_TEXT,
      otpVerifiedAt: signedAt, ip: req.ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
      collectedBy: 'customer (online)', method: 'link_approval',
    };
    const pdf = await renderPdf(agreement, { signedAt, ip: req.ip, otpVerified: true });
    agreement.finalPdf = pdf;
    agreement.pdfHash = sha256(pdf);
    agreement.status = 'signed';
    agreement.otp = undefined;
    entry.usedAt = signedAt;
    agreement.audit.push({ action: 'approved_online', ...customerActor(req), meta: { pdfHash: agreement.pdfHash } });
    await agreement.save();

    // Best effort from here: the customer gets their copy and the team is told.
    req.actor = customerActor(req);
    if (agreement.userId?.email) await emailCopy(agreement, agreement.userId.email, req).catch(() => false);
    await tellAdmins(agreement);
    return res.json({ success: true, data: { approved: true, approvedAt: signedAt, downloadUrl: await issueLink(agreement, req) } });
  } catch (error) {
    console.error('agreement approve error:', error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

module.exports = { review, reviewPdf, otp, approve };
