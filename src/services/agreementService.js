const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const Booking = require('../models/Booking');
const RentalAgreement = require('../models/RentalAgreement');
const UserDocument = require('../models/UserDocument');
const { VERSION, COMPANY, TERMS, CONSENT_TEXT } = require('./agreementTerms');

const startDate = () => new Date(process.env.AGREEMENT_START_DATE || '2026-12-19T00:00:00+05:30');

const isApplicable = (booking) =>
  !!booking && !booking.isDeleted && booking.status !== 'cancelled' && new Date(booking.createdAt) >= startDate();

// What must be on file before a customer can be handed a car.
const missingDocuments = (docs) => {
  const missing = [];
  if (!docs?.aadhaar?.front || !docs?.aadhaar?.back) missing.push('Aadhaar (front and back)');
  if (!docs?.dl?.front) missing.push('Driving licence (front)');
  return missing;
};

const inr = (n) => `Rs. ${Number(n || 0).toLocaleString('en-IN')}`;
const ist = (d, withTime = true) => new Date(d).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
  ...(withTime ? { hour: '2-digit', minute: '2-digit', hour12: true } : {}),
});

const durationText = (start, end) => {
  const hrs = Math.max(1, Math.ceil((new Date(end) - new Date(start)) / 3600000));
  return hrs >= 24 ? `${Math.floor(hrs / 24)} day(s) ${hrs % 24} hr(s)` : `${hrs} hr(s)`;
};

const buildSnapshot = (booking, docs) => {
  const user = booking.userId || {};
  const car = booking.carId || {};
  return {
    company: COMPANY,
    customer: { name: user.name || '', mobile: user.mobile || '', email: user.email || '', address: user.address || '' },
    ids: {
      // Number when we have one, otherwise note that the document image is on file.
      aadhaar: docs?.aadhaar?.maskedNumber || (docs?.aadhaar?.number ? `XXXX XXXX ${String(docs.aadhaar.number).slice(-4)}` : (docs?.aadhaar?.front ? 'Document image on file' : '')),
      pan: docs?.pan?.number || (docs?.pan?.photo ? 'Document image on file' : ''),
      dl: docs?.dl?.number || (docs?.dl?.front ? 'Document image on file' : ''),
    },
    booking: {
      bookingId: booking.bookingId,
      car: car.name || '', registrationNo: car.registrationNo || '',
      startTime: booking.startTime, endTime: booking.endTime,
      duration: durationText(booking.startTime, booking.endTime),
      pickupLocation: booking.pickupLocation || '',
      doorstepDelivery: !!booking.doorstepDelivery, deliveryAddress: booking.deliveryAddress || '',
    },
    charges: {
      rent: booking.bookingFare || 0, gst: booking.gst || 0, doorstep: booking.doorstepCharge || 0,
      securityDeposit: booking.securityDeposit || 0, total: booking.totalAmount || 0,
      paid: booking.amountPaid || 0, balance: Math.max(0, (booking.totalAmount || 0) - (booking.amountPaid || 0)),
      paymentMode: booking.paymentMode || '',
    },
    terms: TERMS,
    templateVersion: VERSION,
  };
};

const agreementNo = (booking) => `AGR-${booking.bookingId}`;

// Draws the agreement; with a signature it adds the signed block and an audit footer.
const LOGO = (() => { try { return fs.readFileSync(path.join(__dirname, '..', 'assets', 'logo.png')); } catch { return null; } })();
// Veekay Cabs' own signature/stamp. Drop a PNG at src/assets/company-sign.png, or point
// COMPANY_SIGN_IMAGE at a file; without one the box shows an "issued electronically" stamp.
const COMPANY_SIGN = (() => {
  try { return fs.readFileSync(process.env.COMPANY_SIGN_IMAGE || path.join(__dirname, '..', 'assets', 'company-sign.png')); } catch { return null; }
})();
const C = { orange: '#E8540A', dark: '#0F172A', text: '#334155', grey: '#64748B', line: '#E2E8F0', soft: '#F8FAFC', softOrange: '#FFF4ED', green: '#047857', greenSoft: '#ECFDF5', greenLine: '#A7F3D0', amber: '#B45309', amberSoft: '#FFFBEB', amberLine: '#FDE68A' };

const renderPdf = (agreement, signature) => new Promise((resolve, reject) => {
  const s = agreement.snapshot;
  const M = 40;
  const doc = new PDFDocument({
    size: 'A4', margins: { top: 60, bottom: 56, left: M, right: M }, bufferPages: true,
    info: { Title: `Rental Agreement ${agreement.agreementNo}`, Author: s.company.name, Subject: `Booking ${s.booking.bookingId}` },
  });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);

  const PW = doc.page.width; const W = PW - 2 * M; const LIMIT = doc.page.height - 64;
  const need = (h) => { if (doc.y + h > LIMIT) { doc.addPage(); doc.y = 60; } };
  const val = (v) => String(v || '—');

  // ── Header (first page) ────────────────────────────────────────────────────
  doc.rect(0, 0, PW, 6).fill(C.orange);
  if (LOGO) doc.image(LOGO, M, 24, { width: 150 });
  else doc.font('Helvetica-Bold').fontSize(18).fillColor(C.orange).text(s.company.name, M, 28);
  const contact = [s.company.tagline, s.company.address, s.company.phone, s.company.email].filter(Boolean).join('  ·  ');
  doc.font('Helvetica').fontSize(7.8).fillColor(C.grey).text(contact, M, 66, { width: 330 });
  doc.font('Helvetica-Bold').fontSize(17).fillColor(C.dark).text('RENTAL AGREEMENT', M, 24, { width: W, align: 'right' });
  doc.font('Helvetica').fontSize(8.5).fillColor(C.grey)
    .text(`Agreement No.  ${agreement.agreementNo}`, M, 46, { width: W, align: 'right' })
    .text(`Version ${s.templateVersion}  ·  Generated ${ist(agreement.createdAt)}`, M, 58, { width: W, align: 'right' });
  const signed = !!signature;
  const chipW = 74; const chipX = PW - M - chipW;
  doc.roundedRect(chipX, 74, chipW, 16, 8).fill(signed ? C.greenSoft : C.amberSoft);
  doc.roundedRect(chipX, 74, chipW, 16, 8).lineWidth(0.6).stroke(signed ? C.greenLine : C.amberLine);
  doc.font('Helvetica-Bold').fontSize(8).fillColor(signed ? C.green : C.amber).text(signed ? (signature.image ? 'SIGNED' : 'APPROVED') : 'DRAFT', chipX, 79, { width: chipW, align: 'center', characterSpacing: 0.8 });
  doc.moveTo(M, 100).lineTo(M + W, 100).lineWidth(0.8).strokeColor(C.line).stroke();
  doc.y = 114;

  // ── Customer and vehicle cards ─────────────────────────────────────────────
  const gap = 14; const cw = (W - gap) / 2; const labW = 74; const valW = cw - 24 - labW;
  const left = [['Name', s.customer.name], ['Mobile', s.customer.mobile], ['Email', s.customer.email]];
  if (s.customer.address) left.push(['Address', s.customer.address]);
  left.push(['Aadhaar', s.ids.aadhaar], ['PAN', s.ids.pan], ['Driving licence', s.ids.dl]);
  const right = [
    ['Vehicle', s.booking.car], ['Registration no.', s.booking.registrationNo],
    ['Pickup', ist(s.booking.startTime)], ['Return', ist(s.booking.endTime)], ['Duration', s.booking.duration],
    [s.booking.doorstepDelivery ? 'Doorstep delivery' : 'Pickup location', s.booking.doorstepDelivery ? s.booking.deliveryAddress : s.booking.pickupLocation],
  ];
  const rowH = (v) => { doc.font('Helvetica-Bold').fontSize(9); return Math.max(13, doc.heightOfString(val(v), { width: valW })) + 5; };
  const measure = (rows) => rows.reduce((h, [, v]) => h + rowH(v), 0);
  const ch = 30 + Math.max(measure(left), measure(right)) + 6;
  need(ch + 12);
  const y0 = doc.y;
  const card = (x, title, rows) => {
    doc.roundedRect(x, y0, cw, ch, 6).lineWidth(0.6).fillAndStroke(C.soft, C.line);
    doc.rect(x, y0 + 12, 3, 11).fill(C.orange);
    doc.font('Helvetica-Bold').fontSize(8.2).fillColor(C.dark).text(title.toUpperCase(), x + 12, y0 + 14, { width: cw - 24, characterSpacing: 0.8 });
    let y = y0 + 32;
    rows.forEach(([l, v]) => {
      doc.font('Helvetica').fontSize(8.5).fillColor(C.grey).text(l, x + 12, y + 1, { width: labW - 4 });
      doc.font('Helvetica-Bold').fontSize(9).fillColor(C.dark).text(val(v), x + 12 + labW, y, { width: valW });
      y += rowH(v);
    });
  };
  card(M, 'Customer', left); card(M + cw + gap, 'Vehicle and rental period', right);
  doc.y = y0 + ch + 18;

  // ── Charges table ──────────────────────────────────────────────────────────
  const heading = (t) => {
    need(46); const y = doc.y;
    doc.rect(M, y, 3, 12).fill(C.orange);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(C.dark).text(t.toUpperCase(), M + 10, y + 1.5, { characterSpacing: 0.8 });
    doc.y = y + 20;
  };
  const amtW = 130;
  const trow = (label, amount, o = {}) => {
    const h = o.h || 22; need(h); const y = doc.y;
    if (o.fill) doc.rect(M, y, W, h).fill(o.fill);
    doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size || 9.5).fillColor(o.color || C.text);
    doc.text(label, M + 12, y + (h - 10) / 2, { width: W - amtW - 24, characterSpacing: o.spacing || 0 });
    doc.text(amount, M + W - amtW - 12, y + (h - 10) / 2, { width: amtW, align: 'right', characterSpacing: o.spacing || 0 });
    doc.y = y + h;
    if (!o.noLine) doc.moveTo(M, doc.y).lineTo(M + W, doc.y).lineWidth(0.5).strokeColor(C.line).stroke();
  };
  heading('Charges and payment');
  trow('DESCRIPTION', 'AMOUNT', { fill: C.dark, color: '#FFFFFF', bold: true, size: 8, h: 20, spacing: 0.8, noLine: true });
  const ch2 = s.charges; let z = 0;
  const line = (l, a, o) => trow(l, a, { fill: z++ % 2 ? C.soft : undefined, ...o });
  line('Rental charges', inr(ch2.rent));
  if (ch2.gst) line('GST', inr(ch2.gst));
  if (ch2.doorstep) line('Doorstep delivery charge', inr(ch2.doorstep));
  line('Security deposit (refundable on return, subject to clause 3)', inr(ch2.securityDeposit));
  trow('Total payable', inr(ch2.total), { fill: C.softOrange, bold: true, color: C.dark, size: 10.5, h: 26 });
  line(`Amount paid${ch2.paymentMode ? `  (${ch2.paymentMode})` : ''}`, inr(ch2.paid));
  trow('Balance due', inr(ch2.balance), { bold: true, color: ch2.balance > 0 ? C.amber : C.green, size: 10.5, h: 26, fill: undefined });
  doc.y += 14;

  // ── Terms ──────────────────────────────────────────────────────────────────
  heading('Terms and conditions');
  s.terms.forEach(([title, text], i) => {
    doc.font('Helvetica').fontSize(8.6);
    const bh = doc.heightOfString(text, { width: W - 20, align: 'justify', lineGap: 1.2 });
    need(bh + 26);
    const y = doc.y;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(C.orange).text(`${i + 1}.`, M, y, { width: 16 });
    doc.font('Helvetica-Bold').fontSize(9).fillColor(C.dark).text(title, M + 20, y, { width: W - 20 });
    doc.font('Helvetica').fontSize(8.6).fillColor(C.text).text(text, M + 20, y + 13, { width: W - 20, align: 'justify', lineGap: 1.2 });
    doc.y = y + 13 + bh + 8;
  });

  // ── Signatures ─────────────────────────────────────────────────────────────
  doc.y += 6; need(230);
  heading('Signatures');
  const sy = doc.y; const bw = cw; const bh2 = 118;
  const sigBox = (x, label) => {
    doc.roundedRect(x, sy, bw, bh2, 6).lineWidth(0.6).stroke(C.line);
    doc.font('Helvetica-Bold').fontSize(7.8).fillColor(C.grey).text(label, x + 12, sy + 10, { width: bw - 24, characterSpacing: 0.8 });
    doc.moveTo(x + 12, sy + 84).lineTo(x + bw - 12, sy + 84).lineWidth(0.6).strokeColor('#94A3B8').stroke();
  };
  sigBox(M, 'FOR VEEKAY CABS'); sigBox(M + bw + gap, 'CUSTOMER');
  doc.font('Helvetica-Bold').fontSize(9).fillColor(C.dark).text(s.company.representative, M + 12, sy + 90, { width: bw - 24 });
  doc.font('Helvetica').fontSize(7.8).fillColor(C.grey).text('On behalf of Veekay Cabs', M + 12, sy + 103, { width: bw - 24 });
  if (COMPANY_SIGN) doc.image(COMPANY_SIGN, M + 14, sy + 24, { fit: [bw - 28, 56], align: 'center', valign: 'center' });
  else {
    // Digital signature seal: who signed, when, and the agreement it belongs to.
    doc.roundedRect(M + 14, sy + 22, bw - 28, 58, 6).lineWidth(0.8).fillAndStroke(C.softOrange, '#FDBA8C');
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.orange).text('DIGITALLY SIGNED BY', M + 14, sy + 29, { width: bw - 28, align: 'center', characterSpacing: 0.8 });
    doc.font('Helvetica-Bold').fontSize(14).fillColor(C.dark).text(s.company.name, M + 20, sy + 41, { width: bw - 40, align: 'center', lineBreak: false, ellipsis: true });
    if (agreement.createdAt) doc.font('Helvetica').fontSize(7.5).fillColor(C.grey).text(`${ist(agreement.createdAt)} (IST)  ·  ${agreement.agreementNo}`, M + 18, sy + 62, { width: bw - 36, align: 'center', lineBreak: false, ellipsis: true });
  }
  const cx = M + bw + gap;
  if (signature && signature.image) doc.image(signature.image, cx + 14, sy + 24, { fit: [bw - 28, 56], align: 'center', valign: 'center' });
  else if (signature) {
    // Approved online: no drawn signature, so show an approval stamp instead.
    doc.roundedRect(cx + 14, sy + 26, bw - 28, 50, 6).lineWidth(0.8).fillAndStroke(C.greenSoft, C.greenLine);
    doc.font('Helvetica-Bold').fontSize(8).fillColor(C.green).text('APPROVED ONLINE  ·  OTP VERIFIED', cx + 14, sy + 36, { width: bw - 28, align: 'center', characterSpacing: 0.6 });
    doc.font('Helvetica-Bold').fontSize(14).fillColor(C.dark).text(s.customer.name, cx + 20, sy + 51, { width: bw - 40, align: 'center', lineBreak: false, ellipsis: true });
  } else doc.font('Helvetica-Oblique').fontSize(8.5).fillColor('#94A3B8').text('Awaiting customer signature', cx + 12, sy + 46, { width: bw - 24, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(9).fillColor(C.dark).text(s.customer.name, cx + 12, sy + 90, { width: bw - 24 });
  doc.font('Helvetica').fontSize(7.8).fillColor(C.grey).text(signature ? `${signature.image ? 'Signed' : 'Approved'} electronically on ${ist(signature.signedAt)} (IST)` : 'Customer', cx + 12, sy + 103, { width: bw - 24 });
  doc.y = sy + bh2 + 12;

  // ── Verification strip ─────────────────────────────────────────────────────
  const strip = (fill, stroke, titleColor, title, body) => {
    doc.font('Helvetica').fontSize(7.8);
    const bhh = doc.heightOfString(body, { width: W - 24, lineGap: 1 }) + 34; need(bhh + 8);
    const y = doc.y;
    doc.roundedRect(M, y, W, bhh, 6).lineWidth(0.6).fillAndStroke(fill, stroke);
    doc.font('Helvetica-Bold').fontSize(8.8).fillColor(titleColor).text(title, M + 12, y + 10, { width: W - 24 });
    doc.font('Helvetica').fontSize(7.8).fillColor(C.text).text(body, M + 12, y + 25, { width: W - 24, lineGap: 1 });
    doc.y = y + bhh + 8;
  };
  if (signature) {
    strip(C.greenSoft, C.greenLine, C.green, signature.image ? 'Electronically signed and verified' : 'Electronically approved and verified',
      `${signature.image ? 'Signed' : 'Approved online'} by ${s.customer.name} on ${ist(signature.signedAt)} (IST)${signature.otpVerified ? ' after one-time password verification of the registered mobile number' : ' (mobile verification not available for this customer; reason recorded)'}. ` +
      `Signing IP: ${signature.ip || 'n/a'}. Customer's confirmation: "${CONSENT_TEXT}"`);
  } else {
    strip(C.amberSoft, C.amberLine, C.amber, 'Draft: not yet signed',
      'This agreement becomes effective only after the customer reviews it and signs at vehicle handover. Details above may still change until then.');
  }
  doc.font('Helvetica').fontSize(7.2).fillColor('#94A3B8').text('Electronic record generated by the Veekay Cabs system. The customer’s electronic signature is governed by clause 11.', M, doc.y, { width: W, align: 'center' });

  // ── Footer on every page ───────────────────────────────────────────────────
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const bm = doc.page.margins.bottom; doc.page.margins.bottom = 0;
    if (i > 0) {
      doc.rect(0, 0, PW, 6).fill(C.orange);
      doc.font('Helvetica-Bold').fontSize(9).fillColor(C.dark).text(`Rental Agreement  ·  ${agreement.agreementNo}`, M, 26, { width: W / 2, lineBreak: false });
      doc.font('Helvetica').fontSize(8.5).fillColor(C.grey).text(s.company.name, M, 26, { width: W, align: 'right', lineBreak: false });
      doc.moveTo(M, 44).lineTo(M + W, 44).lineWidth(0.5).strokeColor(C.line).stroke();
    }
    const fy = doc.page.height - 36;
    doc.moveTo(M, fy - 8).lineTo(M + W, fy - 8).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.font('Helvetica').fontSize(7.5).fillColor(C.grey)
      .text(`${s.company.name}  ·  ${agreement.agreementNo}  ·  Booking ${s.booking.bookingId}`, M, fy, { width: W * 0.7, lineBreak: false })
      .text(`Page ${i + 1} of ${range.count}`, M, fy, { width: W, align: 'right', lineBreak: false });
    doc.page.margins.bottom = bm;
  }
  doc.end();
});

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Rebuilds the snapshot from the live booking + documents. Used until the customer signs,
// so the agreement they review and sign always shows the current rent, payments and IDs.
const computeSnapshot = async (agreement) => {
  const booking = await Booking.findById(agreement.bookingId).populate('userId', 'name mobile email address').populate('carId', 'name registrationNo');
  if (!booking) return null;
  const docs = await UserDocument.findOne({ userId: booking.userId?._id });
  return buildSnapshot(booking, docs);
};
const refreshSnapshot = async (agreement) => {
  const fresh = await computeSnapshot(agreement);
  if (!fresh) return;
  agreement.snapshot = fresh;
  agreement.markModified('snapshot');
};
// The parts of a snapshot the customer actually agrees to.
const agreedPart = (snap) => JSON.stringify({ c: snap?.customer, i: snap?.ids, b: snap?.booking, h: snap?.charges });

// Creates the agreement for an eligible booking (or returns the existing one).
const ensureAgreement = async (bookingId) => {
  const booking = await Booking.findById(bookingId).populate('userId', 'name mobile email address').populate('carId', 'name registrationNo');
  if (!booking || !isApplicable(booking)) return { applicable: false, booking };
  let agreement = await RentalAgreement.findOne({ bookingId: booking._id });
  const docs = await UserDocument.findOne({ userId: booking.userId?._id });
  if (!agreement) {
    agreement = await RentalAgreement.create({
      bookingId: booking._id, userId: booking.userId._id, agreementNo: agreementNo(booking),
      templateVersion: VERSION, snapshot: buildSnapshot(booking, docs),
      status: missingDocuments(docs).length ? 'pending' : 'generated',
      audit: [{ action: 'generated', by: 'system', meta: { templateVersion: VERSION } }],
    });
  } else if (agreement.status === 'pending' && !missingDocuments(docs).length) {
    // Documents arrived after the draft: refresh the ID numbers and make it signable.
    agreement.snapshot = buildSnapshot(booking, docs);
    agreement.markModified('snapshot');
    agreement.status = 'generated';
    agreement.audit.push({ action: 'documents_complete', by: 'system' });
    await agreement.save();
  }
  return { applicable: true, booking, agreement, docs };
};

module.exports = { ensureAgreement, refreshSnapshot, computeSnapshot, agreedPart, renderPdf, sha256, missingDocuments, isApplicable, startDate, CONSENT_TEXT, VERSION };
