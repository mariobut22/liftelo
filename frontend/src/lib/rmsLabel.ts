// "RMS" is a code-like abbreviation (same in every language), not a translatable sentence.
const RMS_PREFIX = 'RMS'

/** Code-like RMS label "RMS MM/YY" from the RMS' effective date (the month it counts for): 2026-08-07 -> "RMS 08/26". Same in every language. */
export const rmsLabel = (value?: string | null): string => {
  const m = /^(\d{4})-(\d{2})(?:-\d{2})?/.exec(String(value ?? ''))
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return ''
  return [RMS_PREFIX, `${m[2]}/${m[1].slice(2)}`].join(' ')
}
