import type { TFunction } from 'i18next'

import type { ElevatorRecord, ElevatorRecordState, ElevatorRecordType } from '../services/api'

/*
 * Helpers of the service logbook (elevator records). The server derives state / days left / superseded and the expiry of annual
 * inspections (performed_on + 12 months); the date maths in the form only drives the live preview (same rule: month-end safe).
 */

export const RECORD_TYPES: ElevatorRecordType[] = ['annual_inspection', 'extraordinary_inspection', 'fire_extinguisher', 'replaced_part', 'other']
/** A technician may only log replaced parts (from the field). */
export const TECHNICIAN_TYPES: ElevatorRecordType[] = ['replaced_part']
export const INSPECTION_TYPES: ElevatorRecordType[] = ['annual_inspection', 'extraordinary_inspection']
export const ANNUAL_MONTHS = 12

export const STATE_TONE: Record<ElevatorRecordState | 'superseded' | 'removed', string> = {
  valid: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  expiring: 'border-amber-200 bg-amber-50 text-amber-800',
  expired: 'border-rose-200 bg-rose-50 text-rose-700',
  no_expiry: 'border-zinc-200 bg-zinc-50 text-zinc-600',
  superseded: 'border-zinc-200 bg-zinc-100 text-zinc-500',
  removed: 'border-zinc-200 bg-zinc-100 text-zinc-500',
}

/** Name shown for a record: its title, else the translated type; the identifier (serial / position) is appended. */
export const recordName = (t: TFunction, record: Pick<ElevatorRecord, 'title' | 'record_type' | 'identifier'>) => {
  const base = record.title || t(`logbook:types.${record.record_type}`)
  return record.identifier ? `${base} (${record.identifier})` : base
}

/** "12 d left" / "last day" / "expired 3 d ago" (null = no expiry). */
export const daysText = (t: TFunction, daysLeft: number | null) => {
  if (daysLeft === null) return ''
  if (daysLeft === 0) return t('logbook:days.today')
  return daysLeft > 0 ? t('logbook:days.left', { count: daysLeft }) : t('logbook:days.ago', { count: -daysLeft })
}
