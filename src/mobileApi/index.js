const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireUser } = require('./token');
const { fail } = require('./util');
const c = require('./controllers');
const { startReconciler } = require('./payments');

const router = express.Router();

const BODY_LIMIT = process.env.MOBILE_BODY_LIMIT || '45mb';
router.use(express.json({ limit: BODY_LIMIT, strict: false }));

// Generous: many app users share one mobile-carrier IP.
router.use(rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.MOBILE_RATE_LIMIT || 240),
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => fail(res, 'Too many requests. Please try again in a minute', null),
}));

// The app's fixed headers (Basic auth, api_key, platform, timezone, language) are
// accepted and ignored on purpose — the contract only asks us not to reject them.
router.use((req, res, next) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) req.body = {};
  next();
});

// public
router.post('/login', c.login);
router.post('/verifyotp', c.verifyotp);
router.get('/dashboard', c.dashboard);
router.post('/dashboard', c.dashboard);
router.post('/carslist', c.carslist);
router.post('/navigationevent', c.navigationevent);
router.post('/contactsync', c.contactsync);

// need a logged-in customer
router.post('/updateprofile', requireUser, c.updateprofile);
router.post('/uploaddoc', requireUser, c.uploaddoc);
router.post('/favoritelist', requireUser, c.favoritelist);
router.post('/favorite', requireUser, c.favorite);
router.post('/checkcoupon', requireUser, c.checkcoupon);
router.post('/checkout', requireUser, c.checkout);
router.post('/booking', requireUser, c.booking);
router.post('/mybookings', requireUser, c.mybookings);
router.post('/cancelbooking', requireUser, c.cancelbooking);

// unknown endpoint / malformed JSON / oversize body -> still a clean JSON envelope
router.use((req, res) => fail(res, 'Not found', null));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) return fail(res, 'The files are too large. Please select smaller photos', null);
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) return fail(res, 'Invalid request', null);
  console.error('[mobileApi] unhandled error:', err && err.message);
  return fail(res, 'Something went wrong. Please try again', null);
});

const PATHS = ['/rest_api/api', '/rest_api/Web'];

// Call once from app.js, BEFORE the website's express.json().
const mount = (app) => {
  app.use(PATHS, router);
  startReconciler();
};

module.exports = { mount, router, PATHS };
