const express = require('express');
const router = express.Router();
const {
  getAllCars,
  getCarStats,
  getCarById,
  createCar,
  updateCar,
  deleteCar,
  toggleCarStatus,
  getExpiryAlerts,
  uploadCarDocument,
  deleteCarDocument,
  bulkUpdatePrice,
} = require('../../controllers/admin/adminCarsController');
const { verifyCarRC, checkCarChallan } = require('../../controllers/admin/adminVehicleVerificationController');
const { protectAdmin, requirePermission, requireAnyPermission } = require('../../middleware/adminAuth');
const { getUploader } = require('../../middleware/upload');

router.use(protectAdmin);

// Documents are managed from Add Car, Edit Car, the car list and Car Documents.
const manageDocs = requireAnyPermission([['carDocuments', 'edit'], ['carListing', 'edit'], ['addCar', 'view']]);
// Turns upload errors (wrong type, over 10 MB) into a clear 400 instead of a 500.
const docUpload = (req, res, next) => getUploader('car-docs').single('file')(req, res, (err) => {
  if (!err) return next();
  const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 10 MB)' : err.message || 'Upload failed';
  return res.status(400).json({ success: false, message });
});

router.get('/expiry-alerts', getExpiryAlerts);
router.get('/stats', getCarStats);
router.patch('/bulk-price', requirePermission('carListing', 'edit'), bulkUpdatePrice);
router.get('/', getAllCars);
router.get('/:id', getCarById);
router.post('/', requirePermission('addCar', 'view'), getUploader('cars').array('images', 10), createCar);
router.put('/:id', requirePermission('carListing', 'edit'), getUploader('cars').array('images', 10), updateCar);
router.delete('/:id', requirePermission('carListing', 'delete'), deleteCar);
router.patch('/:id/toggle', requirePermission('carListing', 'edit'), toggleCarStatus);
router.patch('/:id/documents/:docType', manageDocs, docUpload, uploadCarDocument);
router.delete('/:id/documents/:docType', manageDocs, deleteCarDocument);
router.post('/:id/verify-rc', requirePermission('vehicleVerification', 'edit'), verifyCarRC);
router.post('/:id/check-challan', requirePermission('vehicleVerification', 'edit'), checkCarChallan);

module.exports = router;
