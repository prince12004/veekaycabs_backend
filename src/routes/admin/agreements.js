const express = require('express');
const router = express.Router();
const c = require('../../controllers/admin/adminAgreementsController');
const { protectAdmin, requireAnyPermission } = require('../../middleware/adminAuth');
const { getUploader } = require('../../middleware/upload');

router.use(protectAdmin);

const canSee = requireAnyPermission([['allBookings', 'view'], ['offlineBooking', 'view'], ['arrivals', 'view']]);
const canEdit = requireAnyPermission([['allBookings', 'edit'], ['offlineBooking', 'edit'], ['offlineBooking', 'add']]);

router.get('/booking/:bookingId', canSee, c.getForBooking);
router.get('/:id/pdf', canSee, c.getPdf);
router.post('/:id/otp', canEdit, c.sendOtp);
router.post('/:id/sign', canEdit, c.sign);
router.post('/:id/email', canEdit, c.email);
router.post('/:id/share-link', canEdit, c.shareLink);
router.post('/:id/approval-link', canEdit, c.sendForApproval);

router.get('/customer', canEdit, c.lookupCustomer);
router.post('/customer', canEdit, c.ensureCustomer);
router.post('/customer/:userId/document', canEdit, getUploader('kyc').single('file'), c.uploadCustomerDocument);

module.exports = router;
