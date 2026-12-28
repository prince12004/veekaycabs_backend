/**
 * Every permission the admin panel can grant, in one place.
 *
 * A permission is stored as flat keys on Admin.permissions:
 *   "<section>": true          access to the page
 *   "<section>_<op>": true     view | add | edit | delete (and a few extras)
 *
 * This list mirrors SECTIONS in client/app/admin/manage-admins/page.tsx. Run
 *   node src/scripts/checkPermissions.js
 * to confirm the two lists and every requirePermission() in the routes agree.
 */
const SECTIONS = [
  { key: 'dashboard', ops: ['view'] },
  { key: 'carListing', ops: ['view', 'edit', 'delete'] },
  { key: 'addCar', ops: ['view'] },
  { key: 'carDocuments', ops: ['view', 'edit'] },
  { key: 'carMaintenance', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'vehicleVerification', ops: ['view', 'edit'] },
  { key: 'allBookings', ops: ['view', 'edit', 'delete'], extra: ['uploadMedia', 'extend'] },
  { key: 'offlineBooking', ops: ['view', 'add', 'edit', 'delete'], extra: ['uploadMedia', 'extend'] },
  { key: 'arrivals', ops: ['view'] },
  { key: 'closingBills', ops: ['view'] },
  { key: 'userList', ops: ['view', 'edit', 'delete'] },
  { key: 'kycReview', ops: ['view', 'edit'] },
  { key: 'refunds', ops: ['view', 'edit'] },
  { key: 'paymentLinks', ops: ['view', 'add'] },
  { key: 'lossManagement', ops: ['view', 'add', 'edit'] },
  { key: 'gpsTracking', ops: ['view'] },
  { key: 'publicDisplay', ops: ['view'] },
  { key: 'reports', ops: ['view'] },
  { key: 'blogs', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'slider', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'offers', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'testimonials', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'policyPages', ops: ['view', 'edit'] },
  { key: 'coupons', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'cities', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'contactRequests', ops: ['view', 'edit'] },
  { key: 'seoPages', ops: ['view', 'add', 'edit', 'delete'] },
  { key: 'basicDetails', ops: ['view', 'edit'] },
  { key: 'socialMedia', ops: ['view', 'edit'] },
  { key: 'whatsappTest', ops: ['view'] },
  { key: 'tempoAdmin', ops: ['view', 'add', 'edit', 'delete'] },
];

// Every key a super admin should hold: all sections, all operations.
const fullPermissions = () => {
  const p = {};
  for (const s of SECTIONS) {
    p[s.key] = true;
    for (const op of [...s.ops, ...(s.extra || [])]) p[`${s.key}_${op}`] = true;
  }
  return p;
};

module.exports = { SECTIONS, fullPermissions };
