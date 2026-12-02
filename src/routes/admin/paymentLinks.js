const express = require('express');
const router = express.Router();
const { list, prefill, create, refresh, cancel } = require('../../controllers/admin/adminPaymentLinksController');
const { protectAdmin, requireAnyPermission } = require('../../middleware/adminAuth');

router.use(protectAdmin);

// Links are made from the Payment Links page and from loss records, so
// either permission works.
const canView = requireAnyPermission([['paymentLinks', 'view'], ['lossManagement', 'view']]);
const canCreate = requireAnyPermission([['paymentLinks', 'add'], ['lossManagement', 'edit']]);

router.get('/', canView, list);
router.get('/prefill', canCreate, prefill);
router.post('/', canCreate, create);
router.post('/:id/refresh', canView, refresh);
router.post('/:id/cancel', canCreate, cancel);

module.exports = router;
