const TempoBooking = require('../../models/TempoBooking');
const BookingMedia = require('../../models/BookingMedia');
const lossService = require('../../services/lossService');
const { getFileUrl } = require('../../middleware/upload');
const {
  analyzeDentMedia, TEMPO_PART_CHECKLIST, TEMPO_DENT_PROMPT, isAnthropicConfigured,
} = require('./adminBookingMediaController');

// Pickup / return photos for a Tempo Traveller booking, and the same AI
// pickup-vs-return comparison cars have. (Deleting a photo uses the shared
// DELETE /bookings/:id/media/:mediaId handler — it only needs the media id.)

// POST /api/admin/tempo-bookings/:id/media   (multipart: files[], type=pickup|return, notes)
exports.uploadTempoMedia = async (req, res) => {
  try {
    const booking = await TempoBooking.findById(req.params.id).select('_id');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    const files = req.files || (req.file ? [req.file] : []);
    if (!files.length) return res.status(400).json({ success: false, message: 'No files uploaded' });
    const type = req.body.type === 'return' ? 'return_photos' : 'pickup_photos';
    const media = await BookingMedia.create({
      tempoBookingId: booking._id,
      type,
      urls: files.map((f) => getFileUrl(f)).filter(Boolean),
      notes: req.body.notes || '',
      uploadedBy: 'admin',
    });
    // New return photos make an earlier AI verdict stale.
    if (type === 'return_photos') {
      await TempoBooking.updateOne({ _id: booking._id }, { $unset: { 'dentDetectionResult.analyzedAt': 1 } });
    }
    return res.json({ success: true, data: media });
  } catch (err) {
    console.error('uploadTempoMedia error:', err);
    return res.status(500).json({ success: false, message: 'Failed to upload media' });
  }
};

// GET /api/admin/tempo-bookings/:id/media
exports.getTempoMedia = async (req, res) => {
  try {
    const media = await BookingMedia.find({ tempoBookingId: req.params.id }).sort({ uploadedAt: 1 });
    return res.json({ success: true, data: media });
  } catch (err) {
    console.error('getTempoMedia error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch media' });
  }
};

// POST /api/admin/tempo-bookings/:id/dent-detection   ({ force: true } re-runs)
exports.runTempoDentDetection = async (req, res) => {
  try {
    const booking = await TempoBooking.findById(req.params.id);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    const force = req.body?.force === true || req.query.force === 'true';
    if (!force && booking.dentDetectionResult?.analyzedAt) {
      return res.json({ success: true, data: booking.dentDetectionResult, cached: true });
    }
    if (!isAnthropicConfigured()) {
      return res.status(400).json({ success: false, message: 'AI dent detection not configured. Add ANTHROPIC_API_KEY in server .env.' });
    }
    const all = await BookingMedia.find({ tempoBookingId: booking._id });
    const pickupMedia = all.filter((m) => m.type === 'pickup_photos');
    const returnMedia = all.filter((m) => m.type === 'return_photos');
    if (!pickupMedia.length) return res.status(400).json({ success: false, message: 'No pickup photos/video uploaded yet.' });
    if (!returnMedia.length) return res.status(400).json({ success: false, message: 'No return photos/video uploaded yet.' });

    const analysis = await analyzeDentMedia({ pickupMedia, returnMedia, checklist: TEMPO_PART_CHECKLIST, prompt: TEMPO_DENT_PROMPT });
    if (analysis.error) return res.status(analysis.error.status).json({ success: false, message: analysis.error.message });

    booking.dentDetectionResult = analysis.result;
    await booking.save();
    await lossService.createFromDentDetection(booking, req.admin, 'tempo');
    return res.json({ success: true, data: analysis.result, cached: false });
  } catch (err) {
    console.error('runTempoDentDetection error:', err.response?.data || err.message);
    return res.status(500).json({ success: false, message: 'AI dent detection failed. ' + (err.message || '') });
  }
};
