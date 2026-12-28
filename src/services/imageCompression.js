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

// Videos: at most 720p, H.264 mp4, quality auto. Phone clips of ~7-10 MB shrink to a few MB.
// Set VIDEO_COMPRESSION=off in .env to store videos untouched (e.g. if uploads ever time out).
const VIDEO_MAX_SIDE = 1280;
const videoCompressionOn = () => String(process.env.VIDEO_COMPRESSION || 'on').toLowerCase() !== 'off';
const videoTransformation = () => [{ width: VIDEO_MAX_SIDE, height: VIDEO_MAX_SIDE, crop: 'limit', quality: 'auto', video_codec: 'h264' }];
// Processing runs while the upload request waits, so allow more time than the default 60 s.
const VIDEO_UPLOAD_TIMEOUT_MS = 180000;

module.exports = { imageTransformation, videoTransformation, videoCompressionOn, VIDEO_UPLOAD_TIMEOUT_MS, MAX_SIDE, KYC_MAX_SIDE, VIDEO_MAX_SIDE };
