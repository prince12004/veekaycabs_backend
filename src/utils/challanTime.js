// QuickEKYC challan times are Indian time. Without an explicit zone they must
// be read as IST — otherwise a server running in UTC shifts every challan by
// 5½ hours and can pin it on the wrong booking.
const ISO_LIKE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/;
const DAY_FIRST = /^(\d{2})[-/](\d{2})[-/](\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

const parseChallanTime = (value) => {
  if (!value) return { date: null, timeKnown: false };
  const text = String(value).trim();
  let y; let mo; let d; let h; let mi; let s;
  let m = text.match(ISO_LIKE);
  if (m) [, y, mo, d, h, mi, s] = m;
  else {
    m = text.match(DAY_FIRST);
    if (m) [, d, mo, y, h, mi, s] = m;
  }
  // Anything else (e.g. carrying its own timezone) is left to Date.
  const date = m ? new Date(`${y}-${mo}-${d}T${h || '12'}:${mi || '00'}:${s || '00'}+05:30`) : new Date(text);
  if (Number.isNaN(date.getTime())) return { date: null, timeKnown: false };
  const timeKnown = m ? h !== undefined && !(h === '00' && mi === '00' && (!s || s === '00')) : true;
  return { date, timeKnown };
};

module.exports = { parseChallanTime };
