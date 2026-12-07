import type { TFunction } from 'i18next'

import { unitCtx } from './units'

/** Status strings stored in the database / sent to the API for RMS visit items and interventions. NEVER translate these values. */
export const RMS_STATUS = {
  ok: 'O.K.',
  repairInService: 'Potreban popravak - Dizalo u funkciji',
  repairOutOfService: 'Potreban popravak - Dizalo nije u funkciji',
  /** interventions only: an isolated case (rescue, inspection, unexplained stop that cleared after a reset); no repair needed, no fault created */
  isolatedCase: 'Intervencija',
} as const

/** Earlier stored value of the same status (before it was renamed). History rows are never rewritten, so it is still read. */
export const LEGACY_ISOLATED_CASE = 'Izolirani slučaj'

/** Overall status of a report derived from its per-elevator statuses: the worst one wins (out of service > in service > isolated case > O.K.). */
export const overallStatus = (statuses: Array<string | null | undefined>): string => {
  if (statuses.includes(RMS_STATUS.repairOutOfService)) return RMS_STATUS.repairOutOfService
  if (statuses.includes(RMS_STATUS.repairInService)) return RMS_STATUS.repairInService
  if (statuses.some((status) => status === RMS_STATUS.isolatedCase || status === LEGACY_ISOLATED_CASE)) return RMS_STATUS.isolatedCase
  return RMS_STATUS.ok
}

export const isIsolatedCase = (status: string | null | undefined): boolean =>
  status === RMS_STATUS.isolatedCase || status === LEGACY_ISOLATED_CASE

export const RMS_STATUS_VALUES = [RMS_STATUS.ok, RMS_STATUS.repairInService, RMS_STATUS.repairOutOfService] as const

/** Statuses offered on interventions: the RMS ones plus the isolated case. */
export const INTERVENTION_STATUS_VALUES = [...RMS_STATUS_VALUES, RMS_STATUS.isolatedCase] as const

const LABEL_KEYS: Record<string, string> = {
  [RMS_STATUS.ok]: 'common:rmsStatus.ok',
  [RMS_STATUS.repairInService]: 'common:rmsStatus.repairInService',
  [RMS_STATUS.repairOutOfService]: 'common:rmsStatus.repairOutOfService',
  [RMS_STATUS.isolatedCase]: 'common:rmsStatus.isolatedCase',
  [LEGACY_ISOLATED_CASE]: 'common:rmsStatus.isolatedCase',
}

/** Display label for an API status value in the active language; unknown values are shown unchanged. */
export const rmsStatusLabel = (t: TFunction, status: string | null | undefined, unit?: { unit_type?: string | null } | null): string => {
  if (!status) return ''
  const key = LABEL_KEYS[status]
  // an escalator shows the escalator wording ("Repair required - escalator in service"); the stored status value is the same
  return key ? t(key, { context: unitCtx(unit) }) : status
}
