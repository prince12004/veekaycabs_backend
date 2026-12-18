require('dotenv').config();
const app = require('./app');
const connectDB = require('./config/db');
const { connectRedis } = require('./config/redis');
const cron = require('node-cron');

const PORT = process.env.PORT || 5000;

const startServer = async () => {
  await connectDB();
  await connectRedis();

  cron.schedule('*/30 * * * *', async () => {
    try {
      const Booking = require('./models/Booking');
      const result = await Booking.updateMany(
        { status: { $in: ['confirmed', 'active'] }, endTime: { $lt: new Date() }, isDeleted: { $ne: true } },
        { status: 'completed' }
      );
      if (result.modifiedCount > 0) {
        console.log(`[Cron] Completed ${result.modifiedCount} overdue booking(s)`);
      }
    } catch (err) {
      console.error('[Cron] Error updating overdue bookings:', err.message);
    }
  });

  // Cron: Daily at midnight — expire pending bookings older than 1 hour
  cron.schedule('0 0 * * *', async () => {
    try {
      const Booking = require('./models/Booking');
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const result = await Booking.updateMany(
        { status: 'pending', createdAt: { $lt: oneHourAgo }, isDeleted: { $ne: true } },
        { status: 'cancelled', cancellationReason: 'Payment not received' }
      );
      if (result.modifiedCount > 0) {
        console.log(`[Cron] Expired ${result.modifiedCount} unpaid booking(s)`);
      }
    } catch (err) {
      console.error('[Cron] Error expiring pending bookings:', err.message);
    }
  });

  // Cron: Every 1 min — apply scheduled car inactive/active windows set via
  // the admin "Deactivate Car" modal (inactivePeriod.from/to on the Car model)
  cron.schedule('* * * * *', async () => {
    try {
      const Car = require('./models/Car');
      const now = new Date();

      const wentInactive = await Car.updateMany(
        { isActive: true, isDeleted: { $ne: true }, 'inactivePeriod.from': { $lte: now } },
        { $set: { isActive: false } }
      );
      // Close their downtime-log entries at the scheduled end before the
      // window (inactivePeriod) is wiped below.
      const dueBack = await Car.find(
        { isActive: false, isDeleted: { $ne: true }, 'inactivePeriod.to': { $lt: now } },
        'inactivePeriod.to'
      ).lean();
      if (dueBack.length) {
        const { closeDowntime } = require('./services/downtimeService');
        for (const c of dueBack) await closeDowntime(c._id, c.inactivePeriod.to, 'Schedule');
      }
      const wentActive = await Car.updateMany(
        { isActive: false, isDeleted: { $ne: true }, 'inactivePeriod.to': { $lt: now } },
        { $set: { isActive: true }, $unset: { inactivePeriod: 1 } }
      );

      if (wentInactive.modifiedCount > 0 || wentActive.modifiedCount > 0) {
        console.log(`[Cron] Cars auto-deactivated: ${wentInactive.modifiedCount}, auto-reactivated: ${wentActive.modifiedCount}`);
      }
    } catch (err) {
      console.error('[Cron] Error applying scheduled car status:', err.message);
    }
  });

  // Cron: Every 15 min — send WhatsApp pickup reminder ~2h before startTime
  cron.schedule('*/15 * * * *', async () => {
    try {
      const Booking = require('./models/Booking');
      const { sendPickupReminder } = require('./services/whatsapp');
      const now = new Date();
      const windowEnd = new Date(now.getTime() + 2 * 60 * 60 * 1000);
      const dueBookings = await Booking.find({
        status: 'confirmed',
        pickupReminderSent: false,
        isDeleted: { $ne: true },
        startTime: { $gte: now, $lte: windowEnd },
      })
        .populate('userId', 'name mobile')
        .populate('carId', 'name');

      for (const booking of dueBookings) {
        const mobile = booking.userId?.mobile;
        if (mobile && !String(mobile).startsWith('google_')) {
          await sendPickupReminder(booking.userId, booking, booking.carId);
        }
        booking.pickupReminderSent = true;
        await booking.save();
      }
      if (dueBookings.length > 0) {
        console.log(`[Cron] Sent ${dueBookings.length} pickup reminder(s)`);
      }
    } catch (err) {
      console.error('[Cron] Error sending pickup reminders:', err.message);
    }
  });

  // Cron: Daily 11:00 IST — Loss Management. WhatsApp payment reminders for
  // customer-owed losses (3, 7 and 15 days after a record opens; does nothing
  // unless LOSS_REMINDER_AUTO=true and AISENSY_LOSS_REMINDER_CAMPAIGN is set),
  // and backfill the downtime
  // log for any car that's off the road without an entry.
  cron.schedule('0 11 * * *', async () => {
    try {
      const { runScheduledReminders } = require('./services/lossService');
      const { syncOpenEntries } = require('./services/downtimeService');
      await syncOpenEntries();
      const { sent, skipped } = await runScheduledReminders();
      if (sent || skipped) console.log(`[Cron] Loss reminders: sent ${sent}${skipped ? ` (${skipped})` : ''}`);
      // Closing-bill balances still unpaid after the grace period → Unpaid Dues.
      const { sweepUnpaidDues } = require('./services/lossService');
      const dues = await sweepUnpaidDues();
      if (dues.flagged || dues.skipped) console.log('[Cron] Unpaid dues:', JSON.stringify(dues));
      // Safety net for payment links whose webhook was missed / not set up.
      const { refreshOpenLinks } = require('./services/paymentLinkService');
      const links = await refreshOpenLinks();
      if (links.checked) console.log(`[Cron] Payment links checked: ${links.checked}, newly paid: ${links.paid}`);
    } catch (err) {
      console.error('[Cron] Error running loss reminders:', err.message);
    }
  }, { timezone: 'Asia/Kolkata' });

  // Cron: Daily 03:00 IST — automatic challan checks for cars not checked in
  // CHALLAN_AUTO_CHECK_DAYS (default 7, 0 = off). New unpaid challans go
  // straight to the Loss Register, matched to the booking on their date.
  cron.schedule('0 3 * * *', async () => {
    try {
      const { run } = require('./services/challanAutoCheck');
      const out = await run();
      console.log('[Cron] Challan auto-check:', JSON.stringify(out));
    } catch (err) {
      console.error('[Cron] Error in challan auto-check:', err.message);
    }
  }, { timezone: 'Asia/Kolkata' });

  // Seed initial cities if none exist
  const City = require('./models/City');
  const cityCount = await City.countDocuments();
  if (cityCount === 0) {
    await City.insertMany([
      {
        name: 'Delhi',
        slug: 'delhi',
        pickupLocations: [
          { name: 'Delhi Office', address: 'A 13, 1st Floor, Ganesh Nagar, New Delhi 110092' },
        ],
      },
      {
        name: 'Noida',
        slug: 'noida',
        pickupLocations: [{ name: 'Noida Office', address: 'Sector 18, Noida, UP' }],
      },
      {
        name: 'Gurgaon',
        slug: 'gurgaon',
        pickupLocations: [{ name: 'Gurgaon Office', address: 'DLF Cyber City, Gurgaon, Haryana' }],
      },
      { name: 'Ghaziabad', slug: 'ghaziabad', pickupLocations: [] },
      { name: 'Greater Noida', slug: 'greater-noida', pickupLocations: [] },
    ]);
    console.log('[Seed] 5 cities created');
  }

  app.listen(PORT, () => {
    console.log(`\nVeekay Cabs Server running on port ${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV}`);
    console.log(`Frontend URL: ${process.env.FRONTEND_URL}`);
    console.log(`Health: http://localhost:${PORT}/health`);
    const smsKey = process.env.YOURBULKSMS_AUTH_KEY || '';
    console.log(`SMS: ${smsKey && smsKey !== 'placeholder' ? `✓ key=${smsKey.slice(0,6)}... (${smsKey.length} chars)` : '✗ NOT configured'}\n`);
  });
};

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err.message);
  process.exit(1);
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received. Shutting down gracefully...');
  process.exit(0);
});

startServer();
