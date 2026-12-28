const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { downloadByToken } = require('../controllers/admin/adminAgreementsController');
const approval = require('../controllers/agreementApprovalController');

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many attempts, try again later' } });
router.get('/download/:token', limiter, downloadByToken);

// Customer approval page (no login; protected by the unguessable token and strict limits)
const sendLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 6, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many OTP requests. Please try again in a few minutes.' } });
const approveLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many attempts. Please try again in a few minutes.' } });
router.get('/review/:token', limiter, approval.review);
router.get('/review/:token/pdf', limiter, approval.reviewPdf);
router.post('/review/:token/otp', sendLimiter, approval.otp);
router.post('/review/:token/approve', approveLimiter, approval.approve);

module.exports = router;
