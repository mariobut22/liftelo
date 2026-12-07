// Code-like label of an RMS: "RMS MM/YY" built from the RMS' effective date (the month it counts for), e.g. 2026-08-07 -> "RMS 08/26".
// Same in every language. Accepts 'YYYY-MM-DD' or 'YYYY-MM'; anything else -> ''.
// Month the RMS counts for as "MM/YY" (no "RMS" prefix), e.g. 2026-12-07 -> "12/26"; anything else -> ''.
const rmsPeriod = (value) => {
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?/.exec(String(value || ''));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return '';
  return `${m[2]}/${m[1].slice(2)}`;
};

const rmsLabel = (value) => {
  const period = rmsPeriod(value);
  return period ? `RMS ${period}` : '';
};

module.exports = { rmsLabel, rmsPeriod };
