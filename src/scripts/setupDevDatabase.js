/**
 * Loads a backup (see backupDatabase.js) into the DEV database with customer
 * details masked. Only writes into an empty database; never deletes anything.
 *
 *   node src/scripts/setupDevDatabase.js <backupFolder>/veekaycabs --check   (no database)
 *   node src/scripts/setupDevDatabase.js <backupFolder>/veekaycabs           (uses .env.dev)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const dotenv = require('dotenv');
const mongoose = require('mongoose');

const { BSON } = mongoose.mongo;
const [, , dir, flag] = process.argv;
const CHECK_ONLY = flag === '--check';
const PLACEHOLDER = 'https://placehold.co/600x400?text=Masked';

const PRIVATE_URLS = new Set(['bookingmedias', 'bookings', 'tempobookings', 'userdocuments', 'rentalagreements', 'lossrecords', 'insuranceclaims', 'maintenancelogs', 'refunds', 'paymentlinks', 'users', 'cars', 'tempotravellers']);
const FREE_TEXT = {
  bookings: ['notes', 'note', 'pickupLocation', 'deliveryAddress', 'cancellationReason', 'challanDetails'],
  tempobookings: ['notes', 'note', 'pickupLocation', 'destination'],
  bookingmedias: ['notes'],
  leads: ['notes', 'reason', 'pickupLocation', 'dropLocation'],
  leadactivities: ['message', 'reason'],
  lossrecords: ['description', 'details', 'note', 'recipientName'],
  maintenancelogs: ['remark'],
  contactrequests: ['message', 'name', 'address'],
  insuranceclaims: ['notes', 'note'],
  rentalagreements: ['name', 'address', 'signature', 'ip', 'userAgent'],
};

const counters = new Map();
const fake = (kind, real, make) => {
  if (!counters.has(kind)) counters.set(kind, new Map());
  const map = counters.get(kind);
  if (!map.has(real)) map.set(real, make(map.size + 1));
  return map.get(real);
};
// Numbers starting with 1 are not Indian mobiles, so nothing can reach anyone.
const fakeMobile = (v) => {
  const s = String(v);
  if (!s.trim()) return v;
  if (s.startsWith('google_')) return fake('google', s, (n) => `google_dev${n}`);
  const digits = s.replace(/\D/g, '').slice(-10) || s;
  return fake('mobile', digits, (n) => String(1000000000 + n));
};
const fakeEmail = (v) => (String(v).trim() ? fake('email', String(v).toLowerCase(), (n) => `person${n}@dev.invalid`) : v);
const fakeName = (v) => (String(v).trim() ? fake('name', String(v), (n) => `Customer ${n}`) : v);

const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]*\w/g;
const MOBILE = /(?<![A-Za-z0-9])(?:\+?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?![A-Za-z0-9])/g;
const scrub = (s) => (/^https?:\/\//.test(s) ? s : s.replace(EMAIL, (m) => fakeEmail(m)).replace(MOBILE, (m) => fakeMobile(m)));

const isPlain = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !v._bsontype;

const mask = (value, key, coll, parents) => {
  if (Array.isArray(value)) return value.map((v) => mask(v, key, coll, parents));
  if (isPlain(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (['refreshToken', 'googleId', 'sessionId', 'fcmToken', 'pendingRequestId', 'otp'].includes(k)) continue;
      if (k === 'password' && !['admins', 'crm_users'].includes(coll)) continue;
      if (k === 'raw' && coll === 'vehiclechecks') continue;
      out[k] = mask(v, k, coll, [...parents, key]);
    }
    return out;
  }
  if (typeof value === 'number' && /mobile|phone/i.test(key) && String(value).length >= 10) return fakeMobile(value);
  if (typeof value !== 'string' || !value) return value;

  if (coll === 'settings') return key === 'razorpayKeyId' ? '' : key === 'upiId' ? 'dev@upi' : value;
  // Staff keep their login email so they can sign in to dev.
  if (['admins', 'crm_users'].includes(coll) && ['email', 'password', 'name', 'role'].includes(key)) return value;
  if (/mobile|phone|whatsapp/i.test(key)) return fakeMobile(value);
  if (/email/i.test(key)) return fakeEmail(value);
  if (/^ownerNumber$/.test(key)) return 'MASKED';
  if (/owner_?name|father_?name|accused|^ownerName$|customerName|fullName/i.test(key)) return fakeName(value);
  if (/address|chassis|chasi|engine_?number|engineNumber|policy|financer|licen[cs]e|^dl_?no|gpsDeviceId|profilePic|signature/i.test(key) && coll !== 'cities') return 'MASKED';
  if (coll === 'userdocuments' && !['status', 'type', 'kind'].includes(key)) {
    if (/^https?:\/\//.test(value)) return PLACEHOLDER;
    return fake('id', value, (n) => `MASKED${String(n).padStart(6, '0')}`);
  }
  if ((coll === 'users' || coll === 'leads') && key === 'name') return fakeName(value);
  if (/^razorpay.*Id$/i.test(key)) return fake('rzp', value, (n) => `dev_${n}`);
  if (coll === 'cars' || coll === 'tempotravellers') {
    // Car photos are public and the pages need them; papers are not.
    if (/^https?:\/\//.test(value)) return parents.includes('documents') ? PLACEHOLDER : value;
  } else if (PRIVATE_URLS.has(coll) && /^https?:\/\//.test(value)) return PLACEHOLDER;
  if (FREE_TEXT[coll]?.includes(key)) return 'Masked';
  return scrub(value);
};

const readDocs = (name) => {
  const buf = zlib.gunzipSync(fs.readFileSync(path.join(dir, `${name}.bson.gz`)));
  const docs = [];
  for (let at = 0; at < buf.length;) {
    const size = buf.readInt32LE(at);
    docs.push(BSON.deserialize(buf.subarray(at, at + size)));
    at += size;
  }
  return docs;
};

// Every real customer contact and ID in the backup, to prove none got through.
const realValues = () => {
  const found = new Set();
  const add = (v) => {
    const s = String(v || '').toLowerCase().trim();
    if (!s || s.startsWith('google_')) return;
    if (s.includes('@')) found.add(s);
    else if (/^[\d\s+-]{10,}$/.test(s)) found.add(s.replace(/\D/g, '').slice(-10));
  };
  const each = (coll, pick) => { if (fs.existsSync(path.join(dir, `${coll}.bson.gz`))) readDocs(coll).forEach((d) => pick(d).forEach(add)); };
  each('users', (d) => [d.mobile, d.email]);
  each('leads', (d) => [d.mobile, d.alternateMobile, d.email]);
  each('userdocuments', (d) => [d.aadhaar?.number, d.dl?.number]);
  // Staff and company contacts are allowed to remain.
  ['admins', 'crm_users'].forEach((c) => fs.existsSync(path.join(dir, `${c}.bson.gz`)) && readDocs(c).forEach((d) => found.delete(String(d.email || '').toLowerCase())));
  if (fs.existsSync(path.join(dir, 'settings.bson.gz'))) {
    readDocs('settings').forEach((d) => Object.values(d).forEach((v) => {
      found.delete(String(v).toLowerCase());
      found.delete(String(v).replace(/\D/g, '').slice(-10));
    }));
  }
  return found;
};

const leaksIn = (value, real, at, out) => {
  if (Array.isArray(value)) value.forEach((v) => leaksIn(v, real, at, out));
  else if (isPlain(value)) Object.entries(value).forEach(([k, v]) => leaksIn(v, real, `${at}.${k}`, out));
  else if (typeof value === 'string' || typeof value === 'number') {
    const s = String(value).toLowerCase();
    if (/^https?:\/\//.test(s)) return;
    const tokens = [...(s.match(EMAIL) || []), ...(s.match(/(?<![a-z0-9])\d[\d\s-]{8,}\d(?![a-z0-9])/g) || []).map((t) => t.replace(/\D/g, '').slice(-10))];
    if (tokens.some((t) => real.has(t))) out.set(at, (out.get(at) || 0) + 1);
  }
};

const hostOf = (uri) => (String(uri || '').match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/) || [])[1];

(async () => {
  if (!dir || !fs.existsSync(dir)) throw new Error('Give the backup folder that holds the .bson.gz files');
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.bson.gz')).map((f) => f.replace('.bson.gz', '')).sort();

  let db = null;
  if (!CHECK_ONLY) {
    const root = path.join(__dirname, '..', '..');
    const env = (f) => { try { return dotenv.parse(fs.readFileSync(path.join(root, f))); } catch { return {}; } };
    const uri = process.env.DEV_MONGODB_URI || env('.env.dev').MONGODB_URI;
    if (!uri) throw new Error('Put MONGODB_URI in .env.dev first');
    if (hostOf(uri) === hostOf(env('.env').MONGODB_URI)) throw new Error('That is the LIVE cluster. Use the dev cluster.');
    await mongoose.connect(uri, { autoIndex: false });
    db = mongoose.connection.db;
    if (!/dev/i.test(db.databaseName)) throw new Error(`Database "${db.databaseName}" does not have "dev" in its name`);
    for (const c of await db.listCollections({ type: 'collection' }).toArray()) {
      if (await db.collection(c.name).findOne({})) throw new Error(`Database "${db.databaseName}" is not empty (${c.name}). Nothing was written.`);
    }
  }

  const real = realValues();
  const leaks = new Map();
  let total = 0;
  for (const name of names) {
    const docs = readDocs(name).map((d) => mask(d, '', name, []));
    docs.forEach((d) => leaksIn(d, real, name, leaks));
    total += docs.length;
    console.log(`${String(docs.length).padStart(8)}  ${name}`);
    if (!db || !docs.length) continue;
    // Check before writing: nothing with a real detail may reach dev.
    if (leaks.size) throw new Error(`Real details still present: ${[...leaks.keys()].join(', ')}. Stopped before writing ${name}.`);
    for (let i = 0; i < docs.length; i += 2000) await db.collection(name).insertMany(docs.slice(i, i + 2000), { ordered: false });
    const meta = BSON.EJSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, `${name}.metadata.json.gz`))).toString());
    for (const { key, name: indexName, v, ns, ...options } of meta.indexes || []) {
      if (indexName === '_id_') continue;
      await db.collection(name).createIndex(key, { name: indexName, ...options })
        .catch((e) => console.warn(`  index ${name}.${indexName} skipped: ${e.message}`));
    }
  }

  console.log(`\n${total} documents · ${real.size} real contacts/IDs checked`);
  if (leaks.size) {
    console.log('Still present in:', [...leaks].map(([k, n]) => `${k} (${n})`).join(', '));
    process.exitCode = 1;
  } else console.log(CHECK_ONLY ? 'Check passed: no real customer contact or ID remains. Nothing was written.' : 'Dev database ready.');
  if (db) await mongoose.disconnect();
})().catch(async (e) => { console.error(e.message); await mongoose.disconnect().catch(() => {}); process.exit(1); });
