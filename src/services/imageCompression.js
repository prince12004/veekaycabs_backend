// Cloudinary "incoming" transformation: applied at upload time, so the stored original is
// already resized and re-encoded (phone photos of 4-8 MB become a few hundred KB).
// Only images get it. PDFs, videos and other files are stored as they are.
//   - no side longer than MAX_SIDE (never enlarges a smaller photo)
//   - quality auto:good picks the smallest size that still looks the same
// KYC documents keep a larger size so the small print on Aadhaar / licence stays readable.
const MAX_SIDE = 1920;
const KYC_MAX_SIDE = 2200;

const imageTransformation = (folder = '') => {
  const side = /^kyc(\/|$)/.test(folder) ? KYC_MAX_SIDE : MAX_SIDE;
  return [{ width: side, height: side, crop: 'limit', quality: 'auto:good' }];
};

module.exports = { imageTransformation, MAX_SIDE, KYC_MAX_SIDE };
