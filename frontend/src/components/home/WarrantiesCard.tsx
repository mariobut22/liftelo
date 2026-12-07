import { ChevronRight, ShieldCheck } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Card } from '../ui/card'
import WarrantyBadge from '../warranties/WarrantyBadge'
import { useWarrantySummary } from '../../hooks/queries/useWarranties'
import { cn } from '../../lib/utils'
import { formatYmd } from '../../lib/warranties'
import { unitOptionLabel } from '../../lib/units'

/**
 * Home card "Warranties" (all roles): how many warranties expire soon and the soonest ending ones; rows open the location's
 * Warranties tab. Hidden while the company has no warranties (or the feature is not available yet). Data: GET /api/warranties/summary.
 */
function WarrantiesCard() {
  const { t, i18n } = useTranslation('warranties')
  const { data } = useWarrantySummary()
  if (!data || data.in_force + data.expired === 0) return null
  const expiring = data.expiring > 0

  return (
    <Card
      data-testid="warranties-card"
      data-expiring={data.expiring}
      className={cn('rounded-2xl border p-4 shadow-sm sm:p-6', expiring ? 'border-amber-300 bg-amber-50/60' : 'border-zinc-200')}
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full', expiring ? 'bg-amber-100 text-amber-600' : 'bg-zinc-100 text-zinc-600')}>
            <ShieldCheck className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-zinc-900">{t('home.title')}</p>
            <p data-testid="warranties-expiring" className={cn('text-sm font-medium', expiring ? 'text-amber-700' : 'text-zinc-700')}>
              {expiring ? t('home.expiring', { count: data.expiring }) : t('home.noneExpiring')}
            </p>
            <p className="text-xs text-zinc-500">{t('home.summary', { active: data.active + data.expiring, expired: data.expired })}</p>
          </div>
        </div>
        {data.soonest.length > 0 ? (
          <div className="space-y-2">
            {data.soonest.map((warranty) => (
              <Link
                key={warranty.id}
                to={`/dashboard/locations/${warranty.location_id}#warranties`}
                data-testid="warranties-row"
                className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700 transition-colors hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-zinc-900">{warranty.title}</span>
                  <span className="block truncate text-xs text-zinc-500">
                    {[unitOptionLabel(t, { label: warranty.elevator_label, unit_type: warranty.unit_type }), warranty.location_name].filter(Boolean).join(' · ')} · {t('home.ends', { date: formatYmd(warranty.end_date, i18n.language) })}
                  </span>
                </span>
                <WarrantyBadge warranty={warranty} className="shrink-0" />
                <ChevronRight className="h-4 w-4 shrink-0 text-zinc-400" />
              </Link>
            ))}
          </div>
        ) : null}
        <Link
          to="/dashboard/warranties"
          data-testid="warranties-all"
          className="inline-flex min-h-9 items-center text-xs font-medium text-zinc-500 underline-offset-2 hover:text-zinc-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
        >
          {t('home.viewAll')}
        </Link>
      </div>
    </Card>
  )
}

export default WarrantiesCard
