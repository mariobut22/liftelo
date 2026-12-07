// Code-like label of an RMS: "RMS MM/YY" built from the RMS' effective date (the month it counts for), e.g. 2026-08-07 -> "RMS 08/26".
// Same in every language. Accepts 'YYYY-MM-DD' or 'YYYY-MM'; anything else -> ''.
const rmsLabel = (value) => {
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?/.exec(String(value || ''));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return '';
  return `RMS ${m[2]}/${m[1].slice(2)}`;
};

module.exports = { rmsLabel };
