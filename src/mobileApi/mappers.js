const { fmtIst, fmtIstDate, rupees, siteUrl } = require('./util');

// The app only knows one city id today ("currently always 4").
const APP_CITY_ID = Number(process.env.MOBILE_CITY_ID || 4);

const placeholderUsers = /^User \d{4}$/;

const typeToApp = (t) => (t === 'Hatchback' ? 'Hatch Back' : t || '');
const typeFromApp = (t) => {
  const s = String(t || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  if (s === 'hatchback') return 'Hatchback';
  return s;
};

const transmissionFromApp = (t) => {
  const s = String(t || '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'mannual' || s === 'manual') return 'Manual';
  if (s === 'automatic') return 'Automatic';
  return s;
};

const kycToApp = (status) => {
  if (status === 'verified') return 'Accept';
  if (status === 'rejected') return 'Reject';
  return 'Pending';
};

const logoUrl = () => `${siteUrl()}/logo.png`;

const asUrl = (v) => (v && String(v).startsWith('http') ? String(v) : null);

// User object (verifyotp, updateprofile). `docs` = UserDocument or null.
const userToApp = (user, token, docs) => {
  const name = user.name && !placeholderUsers.test(user.name) ? user.name : null;
  const mobile = String(user.mobile || '');
  return {
    name,
    contact: mobile.startsWith('google_') || mobile.startsWith('admin_') ? '' : mobile,
    email: user.email || null,
    address: user.address || null,
    full_path_image: asUrl(user.profilePic),
    token,
    'documents-status': kycToApp(user.kycStatus),
    doc1: (docs && docs.aadhaar && docs.aadhaar.front) || '',
    doc2: (docs && docs.aadhaar && docs.aadhaar.back) || '',
    license: (docs && docs.dl && docs.dl.front) || '',
    others: '',
  };
};

const cityPlace = (city) => {
  if (!city) return '';
  const first = city.pickupLocations && city.pickupLocations[0];
  return (first && first.name) || city.name || '';
};

const cityToApp = (c) => ({
  city_id: String(APP_CITY_ID),
  short_name: String(c.name || '').replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase(),
  name: c.name || '',
  address: '',
  image: '',
  status: '1',
  full_path: logoUrl(),
});

/**
 * Car object. `ctx` = { favourites:Set<string>, booked:Set<string>, topIds:Set<string>, fares:Map<string,number> }
 * `car.cityId` must be populated (name, pickupLocations, deliveryCharge).
 */
const carToApp = (car, ctx = {}) => {
  const id = String(car._id);
  const city = car.cityId && car.cityId.name ? car.cityId : null;
  const delivery = (city && city.deliveryCharge) || 500; // same value the website's fare uses
  const fare = ctx.fares && ctx.fares.has(id) ? ctx.fares.get(id) : 0;
  return {
    car_id: id,
    is_favourite: ctx.favourites && ctx.favourites.has(id) ? 1 : 0,
    availability: ctx.booked && ctx.booked.has(id) ? 'booked' : 'available',
    overall_fare: rupees(fare),
    city: city ? city.name : '',
    place: cityPlace(city),
    name: car.name || '',
    fuel: car.fuel || '',
    seats: String(car.seats || ''),
    car_type: typeToApp(car.type),
    transmission: car.transmission || '',
    price: String(rupees(car.regularPrice)),
    weekend_price: String(rupees(car.weekendPrice)),
    description: Array.isArray(car.features) && car.features.length ? car.features.join(', ') : '',
    image: (car.images && car.images[0]) || '',
    home_delivery: '1',
    show_top: ctx.topIds && ctx.topIds.has(id) ? '1' : '0',
    show_hide: '1',
    vehicle_number: car.registrationNo || '',
    created: fmtIst(car.createdAt) || '',
    status: car.isActive && !car.isDeleted ? '1' : '0',
    hide_from: null,
    hide_to: null,
    sold_from: null,
    sold_to: null,
    refund_deposit: String(rupees(car.securityDeposit)),
    home_delivery_charge: String(rupees(delivery)),
    car_lat: null,
    car_long: null,
    hide_reason: null,
    sold_remark: null,
  };
};

const blogToApp = (b) => ({
  id: String(b._id),
  title: b.title || '',
  full_path_image: asUrl(b.coverImage) || logoUrl(),
});

// Percentage coupons only: the app has a "percent" field and nothing for flat amounts.
const couponToApp = (c) => ({
  id: String(c._id),
  name: c.code,
  percent: String(Math.round(Number(c.discountValue) || 0)),
  expiry: fmtIstDate(c.validUntil) || '',
  image: '',
  terms: c.description || '',
  min_days: '1',
  secret: '',
  full_path: logoUrl(),
});

module.exports = {
  APP_CITY_ID, typeFromApp, transmissionFromApp, userToApp, cityToApp, carToApp, blogToApp, couponToApp,
  cityPlace, placeholderUsers, kycToApp,
};
