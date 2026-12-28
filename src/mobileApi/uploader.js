const cloudinary = require('cloudinary').v2;
const { imageTransformation } = require('../services/imageCompression');

const MAX_BYTES = 10 * 1024 * 1024;

const isConfigured = () =>
  process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_CLOUD_NAME !== 'placeholder' &&
  process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_KEY !== 'placeholder';

const sniff = (buf) => {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png', kind: 'image' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg', kind: 'image' };
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return { ext: 'webp', mime: 'image/webp', kind: 'image' };
  if (buf.slice(0, 5).toString() === '%PDF-') return { ext: 'pdf', mime: 'application/pdf', kind: 'pdf' };
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'raw' };
  return null;
};

// "data:...;base64,XXXX" or bare base64 -> Buffer (null when not base64)
const decode = (value) => {
  if (typeof value !== 'string') return null;
  const m = value.match(/^data:[^;,]*;base64,(.*)$/s);
  const b64 = (m ? m[1] : value).replace(/\s+/g, '');
  if (!b64 || b64.length < 16 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length ? buf : null;
};

// Is this value a *new* upload (data URI) rather than an existing URL / empty?
const isNewUpload = (value) => typeof value === 'string' && /^data:[^;,]*;base64,/.test(value);

/**
 * Returns { url } or { error }. `upload` is replaceable (module.exports.upload)
 * so tests can run without Cloudinary.
 */
const uploadDataUri = async (value, folder) => {
  const buf = decode(value);
  if (!buf) return { error: 'The selected file could not be read' };
  if (buf.length > MAX_BYTES) return { error: 'File is too large (max 10 MB)' };
  const type = sniff(buf);
  if (!type) return { error: 'Only JPG, PNG, WEBP, PDF or DOCX files are allowed' };
  if (!isConfigured()) return { error: 'File upload is not available right now' };
  try {
    const result = await cloudinary.uploader.upload(`data:${type.mime};base64,${buf.toString('base64')}`, {
      folder: `veekaycabs/${folder}`, // same root as the website uploads (veekaycabs/kyc, veekaycabs/profile)
      resource_type: type.kind === 'raw' ? 'raw' : type.kind === 'pdf' ? 'image' : 'image',
      use_filename: false,
      // Photos are shrunk before they are stored; PDFs and DOCX are left alone.
      ...(type.kind === 'image' ? { transformation: imageTransformation(folder) } : {}),
    });
    return { url: result.secure_url };
  } catch (e) {
    console.error('[mobileApi] upload failed:', e.message);
    return { error: 'File upload failed. Please try again' };
  }
};

const module_ = { uploadDataUri, isNewUpload, decode, sniff, MAX_BYTES };
module.exports = module_;
