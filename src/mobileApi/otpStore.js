const { getRedis } = require('../config/redis');

const mem = new Map(); // key -> { value, expires }

const memSet = (key, value, ttlSec) => mem.set(key, { value: String(value), expires: Date.now() + ttlSec * 1000 });
const memGet = (key) => {
  const e = mem.get(key);
  if (!e) return null;
  if (e.expires < Date.now()) { mem.delete(key); return null; }
  return e.value;
};

// Redis is used only while its connection is actually ready. The server keeps a Redis
// client object even after the socket drops ("Socket closed unexpectedly"), and calling
// it then throws, which would break login. So: use Redis when ready, and on any Redis
// error fall back to the in-process Map for that call.
const redisReady = () => {
  const r = getRedis();
  return r && (r.isReady === undefined || r.isReady) ? r : null;
};
const viaRedis = async (fn, fallback) => {
  const r = redisReady();
  if (!r) return fallback();
  try {
    return await fn(r);
  } catch (e) {
    console.warn('[mobileApi] Redis unavailable, using memory store:', e.message);
    return fallback();
  }
};

const set = (key, value, ttlSec) => viaRedis((r) => r.setEx(key, ttlSec, String(value)), () => memSet(key, value, ttlSec));
const get = (key) => viaRedis((r) => r.get(key), () => memGet(key));
const del = (key) => viaRedis((r) => r.del(key), () => mem.delete(key));
const memIncr = (key, ttlSec) => {
  const n = Number(memGet(key) || 0) + 1;
  const existing = mem.get(key);
  mem.set(key, { value: String(n), expires: existing ? existing.expires : Date.now() + ttlSec * 1000 });
  return n;
};
const incr = (key, ttlSec) => viaRedis(async (r) => {
  const n = await r.incr(key);
  if (n === 1) await r.expire(key, ttlSec);
  return n;
}, () => memIncr(key, ttlSec));

const OTP_TTL = 300;          // 5 minutes
const RESEND_GAP = 30;        // seconds between OTP sends to one number
const SEND_WINDOW = 30 * 60;  // sends are counted over 30 minutes
const MAX_SENDS = 6;
const MAX_WRONG = 5;

const k = {
  otp: (m) => `mobile:otp:${m}`,
  gap: (m) => `mobile:otpgap:${m}`,
  sends: (m) => `mobile:otpsends:${m}`,
  wrong: (m) => `mobile:otpwrong:${m}`,
};

// Returns { allowed: boolean, reason?: string }
const canSend = async (mobile) => {
  if (await get(k.gap(mobile))) return { allowed: false, reason: 'Please wait a few seconds before requesting another OTP' };
  const sends = Number((await get(k.sends(mobile))) || 0);
  if (sends >= MAX_SENDS) return { allowed: false, reason: 'Too many OTP requests. Please try again later' };
  return { allowed: true };
};

const saveOtp = async (mobile, otp) => {
  await set(k.otp(mobile), otp, OTP_TTL);
  await set(k.gap(mobile), '1', RESEND_GAP);
  await incr(k.sends(mobile), SEND_WINDOW);
  await del(k.wrong(mobile));
};

// Returns 'ok' | 'invalid' | 'expired' | 'locked'
const checkOtp = async (mobile, otp) => {
  const wrong = Number((await get(k.wrong(mobile))) || 0);
  if (wrong >= MAX_WRONG) return 'locked';
  const stored = await get(k.otp(mobile));
  if (!stored) return 'expired';
  if (String(stored) !== String(otp)) {
    const n = await incr(k.wrong(mobile), OTP_TTL);
    if (n >= MAX_WRONG) { await del(k.otp(mobile)); return 'locked'; }
    return 'invalid';
  }
  await del(k.otp(mobile));
  await del(k.wrong(mobile));
  return 'ok';
};

module.exports = { canSend, saveOtp, checkOtp };
