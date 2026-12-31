const express = require('express');
const router = express.Router();
const {
  list,
  summary,
  exportCsv,
  recoveryQueue,
  recoverySummary,
  recoveryBookings,
  bulkWriteOff,
  bulkRestore,
  getOne,
  createLoss,
  updateLoss,
  addRecovery,
  deleteRecovery,
  writeOff,
  reverseWriteOff,
  deleteLoss,
  syncBooking,
  customerRisk,
  verifyMatch,
  leakage,
  downtime,
  reminderConfig,
  remind,
  customerReminderPreview,
  remindCustomer,
} = require('../../controllers/admin/adminLossesController');
const {
  listClaims, getClaimForLoss, createClaim, updateClaim, deleteClaim,
} = require('../../controllers/admin/adminInsuranceClaimsController');
const { protectAdmin, requirePermission, superAdminOnly } = require('../../middleware/adminAuth');
const { getUploader } = require('../../middleware/upload');

router.use(protectAdmin);

const canView = requirePermission('lossManagement', 'view');
const canAdd = requirePermission('lossManagement', 'add');
const canEdit = requirePermission('lossManagement', 'edit');

// Fixed paths before /:id
router.get('/summary', canView, summary);
router.get('/export', canView, exportCsv);
router.get('/recovery-queue', canView, recoveryQueue);
router.get('/recovery-summary', canView, recoverySummary);
router.get('/recovery-bookings', canView, recoveryBookings);
// Super admin only, like the write-off on a single loss. Before /:id routes.
router.post('/recovery/write-off', superAdminOnly, bulkWriteOff);
router.post('/recovery/restore', superAdminOnly, bulkRestore);
router.post('/sync-booking/:bookingId', canEdit, syncBooking);
router.get('/leakage', canView, leakage);
router.get('/downtime', canView, downtime);
router.get('/reminders/config', canView, reminderConfig);
router.get('/customers/:userId/reminder', canView, customerReminderPreview);
router.post('/customers/:userId/remind', canEdit, remindCustomer);
// Booking screens show this warning to anyone who can book — not only
// Loss Management users — so it only needs a logged-in admin.
router.get('/customer-risk', customerRisk);

// Insurance claims
router.get('/claims', canView, listClaims);
router.get('/claims/by-loss/:lossId', canView, getClaimForLoss);
router.post('/claims', canEdit, getUploader('loss-media').array('files', 10), createClaim);
router.put('/claims/:id', canEdit, getUploader('loss-media').array('files', 10), updateClaim);
router.delete('/claims/:id', superAdminOnly, deleteClaim);

router.get('/', canView, list);
router.post('/', canAdd, getUploader('loss-media').array('files', 10), createLoss);
router.get('/:id', canView, getOne);
router.put('/:id', canEdit, getUploader('loss-media').array('files', 10), updateLoss);
router.delete('/:id', superAdminOnly, deleteLoss);

router.post('/:id/recoveries', canEdit, getUploader('loss-media').single('screenshot'), addRecovery);
router.delete('/:id/recoveries/:rid', superAdminOnly, deleteRecovery);
router.post('/:id/remind', canEdit, remind);
router.post('/:id/verify-match', canEdit, verifyMatch);

router.post('/:id/write-off', superAdminOnly, writeOff);
router.post('/:id/write-off/reverse', superAdminOnly, reverseWriteOff);

module.exports = router;
