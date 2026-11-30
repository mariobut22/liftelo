import { getLocale } from '../i18n'

/**
 * "5 minutes ago" / "3 hours ago" / "2 days ago" in the UI language from an age in SECONDS (the backend sends ages, not
 * timestamps, so the result does not depend on the browser clock or time zone). Returns null for < 1 minute: the caller shows
 * its own translated "just now".
 */
export function formatAgeAgo(seconds: number): string | null {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return null
  const rtf = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' })
  if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute')
  if (s < 86400) return rtf.format(-Math.floor(s / 3600), 'hour')
  if (s < 86400 * 45) return rtf.format(-Math.floor(s / 86400), 'day')
  if (s < 86400 * 365) return rtf.format(-Math.floor(s / (86400 * 30)), 'month')
  return rtf.format(-Math.floor(s / (86400 * 365)), 'year')
}

/** Absolute date + time (24 h) in the UI language. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })
}
