const IST_OFFSET_MIN = 330;

const ok = (res, message, data = null) =>
  res.status(200).json({ status: 1, message: String(message || 'ok'), data });

const fail = (res, message, data = null) =>
  res.status(200).json({ status: 0, message: String(message || 'Something went wrong'), data });

const pad = (n) => String(n).padStart(2, '0');

// Date -> "YYYY-MM-DD HH:MM:SS" in IST (what the app parses with DateTime.parse)
const fmtIst = (d) => {
  if (!d) return null;
  const t = new Date(new Date(d).getTime() + IST_OFFSET_MIN * 60000);
  if (isNaN(t)) return null;
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ` +
    `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`;
};

// Date -> "YYYY-MM-DD" in IST
const fmtIstDate = (d) => {
  const s = fmtIst(d);
  return s ? s.slice(0, 10) : null;
};

/**
 * Parse what the app sends. Primary format "yy-MM-dd H:m" (IST). Also accepts
 * "yyyy-MM-dd HH:mm[:ss]" (IST) and full ISO strings with a zone, so a manual
 * Postman test works too. Returns a Date or null.
 */
const parseAppDate = (value) => {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;

  let m = s.match(/^(\d{2}|\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (m) {
    let year = Number(m[1]);
    if (m[1].length === 2) year += 2000;
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4] || 0);
    const minute = Number(m[5] || 0);
    const second = Number(m[6] || 0);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
    const utc = Date.UTC(year, month - 1, day, hour, minute, second) - IST_OFFSET_MIN * 60000;
    const d = new Date(utc);
    // Reject overflow such as 30 Feb (Date rolls it over to March)
    const back = new Date(utc + IST_OFFSET_MIN * 60000);
    if (back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
    return d;
  }

  // Anything else with an explicit zone (ISO 8601)
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return isNaN(d) ? null : d;
  }
  return null;
};

// "2 Days 9 Hours" — free text the app shows as is
const durationText = (start, end) => {
  const hours = Math.max(1, Math.ceil((new Date(end) - new Date(start)) / 3600000));
  const days = Math.floor(hours / 24);
  const rem = hours % 24;
  const parts = [];
  if (days) parts.push(`${days} ${days === 1 ? 'Day' : 'Days'}`);
  if (rem || !days) parts.push(`${rem} ${rem === 1 ? 'Hour' : 'Hours'}`);
  return parts.join(' ');
};

// Digits-only, last 10 (matches how the rest of the system identifies a customer)
const mobile10 = (value) => {
  const digits = String(value === undefined || value === null ? '' : value).replace(/\D/g, '');
  return digits.slice(-10);
};

const isValidMobile = (m) => /^[6-9]\d{9}$/.test(m);

// A string field the app may send as number or string
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

// Whole-rupee integer
const rupees = (n) => Math.round(Number(n) || 0);

const siteUrl = () => (process.env.FRONTEND_URL || 'https://veekaycabs.com').replace(/\/+$/, '');

module.exports = {
  ok, fail, fmtIst, fmtIstDate, parseAppDate, durationText, mobile10, isValidMobile, str, rupees, siteUrl,
};
