import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { getCompanyMemberMonthStats } from '../../services/api'
import type { CompanyMonthStats } from '../../types/company-user'

/** The three monthly numbers (this calendar month): RMS, interventions, completed work orders. */
export function MonthStatsView({ stats, testId }: { stats: CompanyMonthStats; testId?: string }) {
  const { t } = useTranslation('users')
  const items = [
    { key: 'rms', label: t('members.stats.rms'), value: stats.rms },
    { key: 'interventions', label: t('members.stats.interventions'), value: stats.interventions },
    { key: 'workOrders', label: t('members.stats.workOrders'), value: stats.work_orders_completed },
  ]
  return (
    <dl className="grid grid-cols-3 gap-2" data-testid={testId}>
      {items.map((item) => (
        <div key={item.key} className="rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-2 text-center">
          <dd className="text-lg font-semibold text-zinc-900">{item.value}</dd>
          <dt className="text-[11px] leading-tight text-zinc-500">{item.label}</dt>
        </div>
      ))}
    </dl>
  )
}

/** Loads lazily (only while expanded). */
export function MemberMonthStats({ memberId }: { memberId: number }) {
  const { t } = useTranslation('users')
  const { data, isLoading, isError } = useQuery({
    queryKey: ['company-user', memberId, 'month-stats'],
    queryFn: () => getCompanyMemberMonthStats(memberId),
    staleTime: 60_000,
  })
  if (isLoading) return <p className="text-xs text-zinc-500">{t('members.stats.loading')}</p>
  if (isError || !data) return <p className="text-xs text-rose-600">{t('members.stats.error')}</p>
  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold uppercase text-zinc-400">{t('members.stats.title')}</p>
      <MonthStatsView stats={data} testId={`member-stats-${memberId}`} />
    </div>
  )
}
