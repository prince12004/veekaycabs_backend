const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const passport = require('passport');
require('dotenv').config();

const { errorHandler, notFound } = require('./middleware/errorHandler');
const { apiLimiter, adminLimiter } = require('./middleware/rateLimiter');

// Public routes
const authRoutes = require('./routes/auth');
const carsRoutes = require('./routes/cars');
const bookingsRoutes = require('./routes/bookings');
const paymentsRoutes = require('./routes/payments');
const documentsRoutes = require('./routes/documents');
const usersRoutes = require('./routes/users');
const couponsRoutes = require('./routes/coupons');
const blogsRoutes = require('./routes/blogs');
const contactRoutes = require('./routes/contact');
const citiesRoutes = require('./routes/cities');

// Admin routes
const adminDashboardRoutes = require('./routes/admin/dashboard');
const adminCarsRoutes = require('./routes/admin/cars');
const adminBookingsRoutes = require('./routes/admin/bookings');
const adminUsersRoutes = require('./routes/admin/users');
const adminDocumentsRoutes = require('./routes/admin/documents');
const adminReportsRoutes = require('./routes/admin/reports');
const adminCouponsRoutes = require('./routes/admin/coupons');
const adminBlogsRoutes = require('./routes/admin/blogs');
const adminCitiesRoutes = require('./routes/admin/cities');
const adminContactsRoutes = require('./routes/admin/contacts');
const adminAdminsRoutes = require('./routes/admin/admins');
const adminTempoRoutes = require('./routes/admin/tempo');
const adminTempoBookingsRoutes = require('./routes/admin/tempoBookings');
const adminTempoSeoRoutes = require('./routes/admin/tempoSeo');
const adminCarSeoRoutes = require('./routes/admin/carSeo');
const adminSettingsRoutes = require('./routes/admin/settings');
const adminSliderRoutes = require('./routes/admin/slider');
const adminTestimonialsRoutes = require('./routes/admin/testimonials');
const adminOffersRoutes = require('./routes/admin/offers');
const adminPolicyRoutes = require('./routes/admin/policy');
const adminWhatsappRoutes = require('./routes/admin/whatsapp');
const adminVehicleVerificationRoutes = require('./routes/admin/vehicleVerification');
const adminGpsRoutes = require('./routes/admin/gps');
const adminMaintenanceRoutes = require('./routes/admin/maintenance');
const adminLossesRoutes = require('./routes/admin/losses');
const adminPaymentLinksRoutes = require('./routes/admin/paymentLinks');
const adminTeamRoutes = require('./routes/admin/team');
const adminEditorUploadRoutes = require('./routes/admin/editorUploads');
const tempoRoutes = require('./routes/tempo');
const favoritesRoutes = require('./routes/favorites');
const publicRoutes = require('./routes/public');

const app = express();

// Trust the Nginx reverse proxy in front of this app so req.ip and the
// X-Forwarded-For header are read correctly (required by express-rate-limit).
app.set('trust proxy', 1);

// Security, compression & logging
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression()); // gzip all responses — reduces bandwidth ~70%
// In development, Next.js may bind to 3000 or fall back to 3000 depending on
// what's free — accept both so local CORS doesn't break on a port bounce.
const allowedOrigins = process.env.NODE_ENV === 'production'
  ? [process.env.FRONTEND_URL || 'http://localhost:3000']
  : [process.env.FRONTEND_URL || 'http://localhost:3000', 'http://localhost:3000', 'http://localhost:3000'];

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })
);
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(passport.initialize());

// Razorpay webhook needs raw body — register before express.json()
app.post(
  '/api/webhooks/razorpay',
  express.raw({ type: 'application/json' }),
  require('./controllers/paymentsController').razorpayWebhook
);

// Mobile-app API (isolated module: own 45 MB body limit, own rate limiter) —
// must be registered before the website's express.json() below.
require('./mobileApi').mount(app);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Static uploads (disk fallback)
app.use('/uploads', express.static('uploads'));

// Rate limiting on all /api routes
app.use('/api', apiLimiter);

// Public API routes
app.use('/api/auth', authRoutes);
app.use('/api/cars', carsRoutes);
app.use('/api/bookings', bookingsRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/documents', documentsRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/coupons', couponsRoutes);
app.use('/api/blogs', blogsRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/cities', citiesRoutes);
app.use('/api/tempo', tempoRoutes);
app.use('/api/favorites', favoritesRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/agreements', require('./routes/agreements'));

// Admin routes (separate tighter rate limit from public API)
app.use('/api/admin', adminLimiter);
app.use('/api/admin/dashboard', adminDashboardRoutes);
app.use('/api/admin/cars', adminCarsRoutes);
app.use('/api/admin/bookings', adminBookingsRoutes);
app.use('/api/admin/users', adminUsersRoutes);
app.use('/api/admin/documents', adminDocumentsRoutes);
app.use('/api/admin/agreements', require('./routes/admin/agreements'));
app.use('/api/admin/reports', adminReportsRoutes);
app.use('/api/admin/coupons', adminCouponsRoutes);
app.use('/api/admin/blogs', adminBlogsRoutes);
app.use('/api/admin/cities', adminCitiesRoutes);
app.use('/api/admin/contact-requests', adminContactsRoutes);
app.use('/api/admin/admins', adminAdminsRoutes);
app.use('/api/admin/team', adminTeamRoutes);
app.use('/api/admin/editor-uploads', adminEditorUploadRoutes);
app.use('/api/admin/tempo', adminTempoRoutes);
app.use('/api/admin/tempo-bookings', adminTempoBookingsRoutes);
app.use('/api/admin/tempo-seo', adminTempoSeoRoutes);
app.use('/api/admin/car-seo-pages', adminCarSeoRoutes);
app.use('/api/admin/settings', adminSettingsRoutes);
app.use('/api/admin/slider', adminSliderRoutes);
app.use('/api/admin/testimonials', adminTestimonialsRoutes);
app.use('/api/admin/offers', adminOffersRoutes);
app.use('/api/admin/policy', adminPolicyRoutes);
app.use('/api/admin/whatsapp', adminWhatsappRoutes);
app.use('/api/admin/vehicle-verification', adminVehicleVerificationRoutes);
app.use('/api/admin/gps', adminGpsRoutes);
app.use('/api/admin/maintenance', adminMaintenanceRoutes);
app.use('/api/admin/losses', adminLossesRoutes);
app.use('/api/admin/payment-links', adminPaymentLinksRoutes);

// Health check
app.get('/health', (req, res) =>
  res.json({ status: 'OK', timestamp: new Date().toISOString(), env: process.env.NODE_ENV })
);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
