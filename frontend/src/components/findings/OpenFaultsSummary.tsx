import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '../../lib/utils'
import { setCtx } from '../../lib/units'
import { UnitTypeBadge } from '../units/UnitTypeBadge'
import { SeverityBadge, StateBadge } from './FindingBadges'
import { useDaysText } from './useDaysText'
import type { Finding } from '../../services/api'

interface OpenFaultsSummaryProps {
  faults: Finding[]
  /** units of the location (wording "devices" once there is an escalator; type badges) */
  units?: Array<{ id: number; label: string; unit_type?: string | null }>
}

/** Faults longer than this start collapsed (mobile: the form must stay reachable). */
const COLLAPSE_ABOVE = 3

/**
 * Top of the RMS form: ALL open faults of the chosen location, grouped by elevator / escalator, with severity, state,
 * age and description. The answer per fault is given further down, under each elevator.
 */
function OpenFaultsSummary({ faults, units }: OpenFaultsSummaryProps) {
  const { t } = useTranslation('findings')
  const daysText = useDaysText()
  const [expanded, setExpanded] = useState<boolean | null>(null)
  if (faults.length === 0) return null
  const open = expanded ?? faults.length <= COLLAPSE_ABOVE
  const urgent = faults.some((fault) => fault.severity === 'out_of_service')

  const groups = new Map<string, { key: string; label: string; unit?: { id: number; unit_type?: string | null }; faults: Finding[] }>()
  for (const fault of faults) {
    const unit = units?.find((candidate) => (fault.elevator_id ? candidate.id === fault.elevator_id : candidate.label === fault.elevator_label))
    const key = fault.elevator_id ? `id-${fault.elevator_id}` : `label-${fault.elevator_label}`
    if (!groups.has(key)) groups.set(key, { key, label: unit?.label ?? fault.elevator_label, unit, faults: [] })
    groups.get(key)?.faults.push(fault)
  }

  return (
    <div
      data-testid="open-faults-summary"
      className={cn('space-y-2 rounded-xl border p-3', urgent ? 'border-rose-200 bg-rose-50/60' : 'border-amber-200 bg-amber-50/60')}
    >
      <button
        type="button"
        data-testid="open-faults-summary-toggle"
        aria-expanded={open}
        onClick={() => setExpanded(!open)}
        className="flex min-h-11 w-full items-center justify-between gap-2 text-left"
      >
        <span className="text-sm font-semibold text-zinc-900">{t('rmsSummary.title', { count: faults.length, context: setCtx(units) })}</span>
        <span className="flex items-center gap-1 text-xs text-zinc-600">
          {open ? t('rmsSummary.hide') : t('rmsSummary.show')}
          <ChevronDown className={cn('h-4 w-4 transition-transform', open ? 'rotate-180' : '')} aria-hidden="true" />
        </span>
      </button>
      {open ? (
        <div className="space-y-3">
          <p className="text-xs text-zinc-600">{t('rmsSummary.hint', { context: setCtx(units) })}</p>
          {[...groups.values()].map((group) => (
            <div key={group.key} data-testid="open-faults-group" data-elevator={group.label} className="space-y-1.5">
              <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-zinc-800">
                {group.label}
                <UnitTypeBadge unit={group.unit} />
              </p>
              <ul className="space-y-1.5">
                {group.faults.map((fault) => (
                  <li key={fault.id} data-testid="summary-fault" data-finding-id={fault.id} className="space-y-1 rounded-md bg-white/80 p-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <SeverityBadge severity={fault.severity} />
                      <StateBadge state={fault.state} />
                      <span className="text-xs text-zinc-500">{daysText(fault)}</span>
                    </div>
                    <p className="break-words text-sm text-zinc-800">{fault.description}</p>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export default OpenFaultsSummary
