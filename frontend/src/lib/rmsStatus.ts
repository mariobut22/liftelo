import type { TFunction } from 'i18next'

import { unitCtx } from './units'

/** Status strings stored in the database / sent to the API for RMS visit items and interventions. NEVER translate these values. */
export const RMS_STATUS = {
  ok: 'O.K.',
  repairInService: 'Potreban popravak - Dizalo u funkciji',
  repairOutOfService: 'Potreban popravak - Dizalo nije u funkciji',
  /** interventions only: an isolated case (rescue, inspection, unexplained stop that cleared after a reset); no repair needed, no fault created */
  isolatedCase: 'Izolirani slučaj',
} as const

export const RMS_STATUS_VALUES = [RMS_STATUS.ok, RMS_STATUS.repairInService, RMS_STATUS.repairOutOfService] as const

/** Statuses offered on interventions: the RMS ones plus the isolated case. */
export const INTERVENTION_STATUS_VALUES = [...RMS_STATUS_VALUES, RMS_STATUS.isolatedCase] as const

const LABEL_KEYS: Record<string, string> = {
  [RMS_STATUS.ok]: 'common:rmsStatus.ok',
  [RMS_STATUS.repairInService]: 'common:rmsStatus.repairInService',
  [RMS_STATUS.repairOutOfService]: 'common:rmsStatus.repairOutOfService',
  [RMS_STATUS.isolatedCase]: 'common:rmsStatus.isolatedCase',
}

/** Display label for an API status value in the active language; unknown values are shown unchanged. */
export const rmsStatusLabel = (t: TFunction, status: string | null | undefined, unit?: { unit_type?: string | null } | null): string => {
  if (!status) return ''
  const key = LABEL_KEYS[status]
  // an escalator shows the escalator wording ("Repair required - escalator in service"); the stored status value is the same
  return key ? t(key, { context: unitCtx(unit) }) : status
}
