import { useTranslation } from 'react-i18next'

import { unitTypeOf, type UnitType } from '../../lib/units'
import { UnitIcon } from './UnitIcon'

/**
 * Small type chip (icon + word). Escalators always show it; elevators only when `showElevator` is set (a list that mixes both),
 * so elevator-only screens stay exactly as before.
 */
export function UnitTypeBadge({
  unit,
  type,
  showElevator = false,
  className = '',
}: {
  unit?: { unit_type?: string | null } | null
  type?: UnitType
  showElevator?: boolean
  className?: string
}) {
  const { t } = useTranslation()
  const resolved = type ?? unitTypeOf(unit)
  if (resolved === 'elevator' && !showElevator) return null
  return (
    <span
      data-testid="unit-type-badge"
      data-unit-type={resolved}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-xs font-medium text-zinc-600 ${className}`}
    >
      <UnitIcon type={resolved} className="h-3 w-3" />
      {t(`common:units.${resolved}`)}
    </span>
  )
}
