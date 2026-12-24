// ตัวช่วยเรื่องวันที่ (โซนเวลาไทย UTC+7 คงที่)
const BKK_OFFSET_MS = 7 * 3600 * 1000;

const bkkDate = (d = new Date()) =>
  new Date(d.getTime() + BKK_OFFSET_MS).toISOString().slice(0, 10);

const addDays = (dateStr, n) => {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const diffDays = (a, b) =>
  Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !Number.isNaN(Date.parse(s + 'T00:00:00Z'));

const log = (obj) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj }));

module.exports = { BKK_OFFSET_MS, bkkDate, addDays, diffDays, isDate, log };
