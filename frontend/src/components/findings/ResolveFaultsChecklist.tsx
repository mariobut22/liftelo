import { useTranslation } from 'react-i18next'

import { cn } from '../../lib/utils'
import { SeverityBadge, StateBadge } from './FindingBadges'
import { useDaysText } from './useDaysText'
import type { Finding } from '../../services/api'

interface ResolveFaultsChecklistProps {
  idPrefix: string
  elevatorLabel: string
  faults: Finding[]
  resolveIds: number[]
  onToggle: (findingId: number, checked: boolean) => void
}

/**
 * Under an elevator in the intervention form: "This intervention resolves:" + a checkbox per open fault. Every ticked fault gets
 * a 'resolved' event linked to this intervention when it is saved (admin and technician).
 */
function ResolveFaultsChecklist({ idPrefix, elevatorLabel, faults, resolveIds, onToggle }: ResolveFaultsChecklistProps) {
  const { t } = useTranslation('findings')
  const daysText = useDaysText()
  if (faults.length === 0) return null

  return (
    <div data-testid="resolve-faults" data-elevator={elevatorLabel} className="w-full basis-full space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
      <div>
        <p className="text-sm font-semibold text-zinc-900">{t('resolveList.title')}</p>
        <p className="text-xs text-zinc-500">{t('resolveList.hint')}</p>
      </div>
      <ul className="space-y-2">
        {faults.map((fault) => {
          const checked = resolveIds.includes(fault.id)
          return (
            <li key={fault.id} data-testid="open-fault" data-finding-id={fault.id}>
              <label
                className={cn(
                  'flex min-h-11 cursor-pointer items-start gap-3 rounded-md border bg-white/80 p-2',
                  checked ? 'border-emerald-500 ring-1 ring-emerald-300' : 'border-zinc-200'
                )}
              >
                <input
                  type="checkbox"
                  id={`${idPrefix}-${fault.id}`}
                  data-testid="resolve-fault-checkbox"
                  checked={checked}
                  onChange={(event) => onToggle(fault.id, event.target.checked)}
                  className="mt-1 h-5 w-5 shrink-0"
                />
                <span className="min-w-0 space-y-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <SeverityBadge severity={fault.severity} />
                    <StateBadge state={fault.state} />
                    <span className="text-xs text-zinc-500">{daysText(fault)}</span>
                  </span>
                  <span className="block break-words text-sm text-zinc-800">{fault.description}</span>
                </span>
              </label>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export default ResolveFaultsChecklist
