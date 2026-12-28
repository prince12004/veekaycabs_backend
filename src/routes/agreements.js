const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { downloadByToken } = require('../controllers/admin/adminAgreementsController');

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many attempts, try again later' } });
router.get('/download/:token', limiter, downloadByToken);

module.exports = router;
