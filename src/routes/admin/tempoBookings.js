const express = require('express');
const router = express.Router();
const { protectAdmin, requirePermission } = require('../../middleware/adminAuth');
const {
  getAllTempoBookings,
  getTempoBookingById,
  createOfflineTempoBooking,
  updateTempoBooking,
  deleteTempoBooking,
  markCarReceived,
  closeTempoBooking,
  markTempoRefundPaid,
  getTempoClosingBills,
  sendTempoClosingBillWhatsApp,
} = require('../../controllers/admin/adminTempoBookingsController');

router.use(protectAdmin);

router.get('/', getAllTempoBookings);
router.get('/closing-bills', getTempoClosingBills);
router.get('/:id', getTempoBookingById);
router.post('/offline', requirePermission('tempoAdmin', 'add'), createOfflineTempoBooking);
router.put('/:id', requirePermission('tempoAdmin', 'edit'), updateTempoBooking);
router.delete('/:id', requirePermission('tempoAdmin', 'delete'), deleteTempoBooking);
router.patch('/:id/car-received', requirePermission('tempoAdmin', 'edit'), markCarReceived);
router.patch('/:id/close', requirePermission('tempoAdmin', 'edit'), closeTempoBooking);
router.patch('/:id/refund-paid', requirePermission('tempoAdmin', 'edit'), markTempoRefundPaid);
router.post('/:id/closing-bill/send-whatsapp', requirePermission('tempoAdmin', 'edit'), require('../../middleware/upload').getUploader('booking-invoices').single('file'), sendTempoClosingBillWhatsApp);

// Pickup / return photos + AI dent detection
const { uploadTempoMedia, getTempoMedia, runTempoDentDetection } = require('../../controllers/admin/adminTempoMediaController');
const { deleteBookingMedia } = require('../../controllers/admin/adminBookingMediaController');
const { getUploader } = require('../../middleware/upload');
router.get('/:id/media', getTempoMedia);
router.post('/:id/media', requirePermission('tempoAdmin', 'edit'), getUploader('booking-media').array('files', 10), uploadTempoMedia);
router.delete('/:id/media/:mediaId', requirePermission('tempoAdmin', 'edit'), deleteBookingMedia);
router.post('/:id/dent-detection', requirePermission('tempoAdmin', 'edit'), runTempoDentDetection);

module.exports = router;
