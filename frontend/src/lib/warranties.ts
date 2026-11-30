import type { TFunction } from 'i18next'

import { getLocale } from '../i18n'
import type { Warranty, WarrantyState } from '../services/api'

/*
 * Warranty helpers. The server derives end date / days left / state (utils/warranties.js); the date maths here only drives the
 * live preview in the form and must stay identical to the server (installed_on + N months, month-end safe).
 */

export const MAX_MONTHS = 240
export const MIN_MONTHS = 1

const pad = (n: number) => String(n).padStart(2, '0')

/** 'YYYY-MM-DD' -> Date at local midnight, or null when it is not a real calendar date. */
export const parseYmd = (value: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return date.getFullYear() === Number(match[1]) && date.getMonth() === Number(match[2]) - 1 && date.getDate() === Number(match[3]) ? date : null
}

export const todayYmd = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`

/** installed_on + N months, month-end safe (31 Jan + 1 month = 28/29 Feb). Null for an invalid date. */
export const addMonthsYmd = (value: string, months: number): string | null => {
  const date = parseYmd(value)
  if (!date || !Number.isInteger(months)) return null
  const total = date.getFullYear() * 12 + date.getMonth() + months
  const year = Math.floor(total / 12)
  const month = total % 12
  const lastDay = new Date(year, month + 1, 0).getDate()
  return `${year}-${pad(month + 1)}-${pad(Math.min(date.getDate(), lastDay))}`
}

/** Local-time safe date formatting of a 'YYYY-MM-DD' string (no UTC shift). */
export const formatYmd = (value: string | null | undefined, language?: string): string => {
  const date = value ? parseYmd(value.slice(0, 10)) : null
  return date ? date.toLocaleDateString(getLocale(language)) : '—'
}

export const toMonths = (amount: number, unit: 'months' | 'years') => (unit === 'years' ? amount * 12 : amount)

/** Text such as "2 years" or "18 months" (whole years when divisible by 12). */
export const durationText = (t: TFunction, months: number) =>
  months % 12 === 0 ? t('warranties:duration.years', { count: months / 12 }) : t('warranties:duration.months', { count: months })

export const STATE_TONE: Record<WarrantyState, string> = {
  active: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  expiring_soon: 'border-amber-200 bg-amber-50 text-amber-800',
  expired: 'border-zinc-200 bg-zinc-100 text-zinc-600',
}

/** Short days text: "706 d left", "ends today", "ended 3 d ago". */
export const daysText = (t: TFunction, daysLeft: number) => {
  if (daysLeft === 0) return t('warranties:days.endsToday')
  return daysLeft > 0 ? t('warranties:days.left', { count: daysLeft }) : t('warranties:days.endedAgo', { count: -daysLeft })
}

const csvCell = (value: unknown) => {
  let text = value == null ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}` // spreadsheet formula injection
  return `"${text.replace(/"/g, '""')}"`
}

/** Downloads the given warranties as a CSV file (UTF-8 with BOM so Excel shows Croatian letters). */
export const downloadWarrantiesCsv = (t: TFunction, items: Warranty[]) => {
  const header = ['location', 'elevator', 'title', 'supplier', 'document', 'installedOn', 'durationMonths', 'endDate', 'state', 'daysLeft', 'notes'].map((key) =>
    t(`warranties:csv.${key}`)
  )
  const lines = items.map((w) =>
    [
      w.location_name ?? '',
      w.elevator_label ?? '',
      w.title,
      w.supplier ?? '',
      w.document_ref ?? '',
      w.installed_on,
      w.duration_months,
      w.end_date,
      t(`warranties:state.${w.state}`),
      w.days_left,
      w.notes ?? '',
    ]
      .map(csvCell)
      .join(',')
  )
  const blob = new Blob(['﻿' + [header.map(csvCell).join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${t('warranties:csv.file')}.csv`
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}
