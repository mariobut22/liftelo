import { useTranslation } from 'react-i18next'

import type { BillingCurrent } from '../../types/billing'

type Props = { usage: BillingCurrent['usage'] }

/**
 * Settings > Subscription: "Elevators 37 / 50" with a progress bar (amber from 80%, red at 100%).
 * Unlimited plans show only the count. A company above its limit (grandfathered) keeps all elevators and gets a short explanation.
 */
function ElevatorUsageCard({ usage }: Props) {
  const { t } = useTranslation()
  const used = usage.elevators_used ?? 0
  const limit = usage.elevator_limit ?? null
  const unlimited = limit === null || usage.elevator_unlimited
  const percent = unlimited || !limit ? 0 : Math.min(100, Math.round((used / limit) * 100))
  const full = !unlimited && limit !== null && used >= limit
  const near = !unlimited && !full && percent >= 80
  const over = !unlimited && limit !== null && used > limit
  const barColor = full ? 'bg-rose-500' : near ? 'bg-amber-500' : 'bg-emerald-500'

  return (
    <div className="rounded-lg border border-zinc-200 p-4 md:col-span-4" data-testid="elevator-usage" data-state={full ? 'full' : near ? 'near' : 'ok'}>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-xs uppercase tracking-wide text-zinc-400">{t('settings:billing.elevators')}</p>
        <p className="text-sm font-semibold text-zinc-900" data-testid="elevator-usage-value">
          {unlimited ? t('settings:billing.elevatorsUnlimited', { used }) : `${used} / ${limit}`}
        </p>
      </div>
      {!unlimited ? (
        <div
          className="mt-2 h-2 w-full overflow-hidden rounded-full bg-zinc-200"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={limit ?? 0}
          aria-valuenow={Math.min(used, limit ?? used)}
          aria-label={t('settings:billing.elevators')}
        >
          <div className={`h-full rounded-full ${barColor}`} style={{ width: `${percent}%` }} data-testid="elevator-usage-bar" />
        </div>
      ) : null}
      {over ? (
        <p className="mt-2 text-xs text-rose-700" data-testid="elevator-usage-note">{t('settings:billing.elevatorsOver')}</p>
      ) : full ? (
        <p className="mt-2 text-xs text-rose-700" data-testid="elevator-usage-note">{t('settings:billing.elevatorsFull')}</p>
      ) : near ? (
        <p className="mt-2 text-xs text-amber-700" data-testid="elevator-usage-note">{t('settings:billing.elevatorsNear')}</p>
      ) : null}
    </div>
  )
}

export default ElevatorUsageCard
