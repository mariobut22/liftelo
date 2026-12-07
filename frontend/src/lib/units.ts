/*
 * Maintained units: an elevator or an escalator (the API field is `unit_type`; rows missing it are elevators, e.g. before the
 * 20261206 migration). Escalators live in the same table as elevators and behave identically; only the wording and the form differ.
 *
 * Wording rules (docs/decisions.md 2026-12-06):
 *  - a text about ONE unit uses the i18next context of its type: t('key', { context: unitCtx(unit) }) -> `key` (elevator, unchanged) or `key_escalator`.
 *  - a text about a SET of units uses t('key', { context: setCtx(units) }) -> `key` (elevators only, unchanged) or `key_mixed` as soon as the set
 *    contains an escalator ("units" / "uređaji" or "Elevators and escalators").
 */
import type { UnitType } from '../services/api'

export type { UnitType }

type WithType = { unit_type?: string | null } | null | undefined

/** i18next context suffix of escalator texts (`key_escalator`). */
export const ESCALATOR_CTX = 'escalator' as const

export const unitTypeOf = (unit: WithType): UnitType => (unit?.unit_type === 'escalator' ? 'escalator' : 'elevator')

export const isEscalator = (unit: WithType) => unitTypeOf(unit) === 'escalator'

export const hasEscalator = (units: ReadonlyArray<WithType> | null | undefined) => Boolean(units?.some((unit) => isEscalator(unit)))

/** i18next context for text about a single unit (undefined keeps the original elevator wording). */
export const unitCtx = (unit: WithType): 'escalator' | undefined => (isEscalator(unit) ? ESCALATOR_CTX : undefined)

/** i18next context for text about a set of units: 'mixed' as soon as it contains an escalator. */
export const setCtx = (units: ReadonlyArray<WithType> | null | undefined): 'mixed' | undefined => (hasEscalator(units) ? 'mixed' : undefined)

/** Plain-text label for pickers / <option>: the label, plus "(Escalator)" for escalators; elevators stay unchanged. */
export const unitOptionLabel = (t: (key: string) => string, unit: { label?: string | null; unit_type?: string | null }) =>
  isEscalator(unit) ? `${unit.label ?? ''} (${t('common:units.escalator')})` : (unit.label ?? '')
