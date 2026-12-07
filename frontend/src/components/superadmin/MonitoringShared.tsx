import type { ReactNode } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { ServerOff } from 'lucide-react'

import { Button } from '../ui/button'
import EmptyState from '../ui/empty-state'
import { CardSkeleton, KpiSkeleton, ListSkeleton } from '../ui/skeletons'
import { cn } from '../../lib/utils'

/** Card used by all monitoring panels (same look as the cards on the dashboard). */
export function PanelCard({ title, aside, children, className }: { title?: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm sm:p-6', className)}>
      {title || aside ? (
        <div className="mb-3 flex items-start justify-between gap-2">
          {title ? <h2 className="text-lg font-semibold text-zinc-900">{title}</h2> : <span />}
          {aside}
        </div>
      ) : null}
      {children}
    </section>
  )
}

export function Stat({ label, value, hint, tone = 'default' }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'default' | 'good' | 'warn' | 'bad' }) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm">
      <p className="text-xs text-zinc-500 sm:text-sm">{label}</p>
      <p
        className={cn(
          'mt-1 text-2xl font-semibold tabular-nums text-zinc-900',
          tone === 'good' && 'text-emerald-700',
          tone === 'warn' && 'text-amber-700',
          tone === 'bad' && 'text-red-700'
        )}
      >
        {value}
      </p>
      {hint ? <p className="mt-1 text-xs text-zinc-500">{hint}</p> : null}
    </div>
  )
}

/** Loading / error (translated ApiError message) / retry wrapper around a TanStack query. */
export function QueryBoundary<T>({ query, children, list = false }: { query: UseQueryResult<T, Error>; children: (data: T) => ReactNode; /** inside a card: a few list rows instead of KPI tiles + card */ list?: boolean }) {
  const { t } = useTranslation('superadmin')
  if (query.isLoading) {
    return (
      <div className="space-y-4 sm:space-y-6" aria-busy="true" data-testid="panel-skeleton">
        <span role="status" className="sr-only">{t('monitoring.loading')}</span>
        {list ? (
          <ListSkeleton rows={3} />
        ) : (
          <>
            <KpiSkeleton />
            <CardSkeleton rows={3} />
          </>
        )}
      </div>
    )
  }
  if (query.isError || !query.data) {
    return (
      <EmptyState
        icon={ServerOff}
        title={query.error?.message || t('monitoring.loadError')}
        action={
          <Button variant="outline" onClick={() => void query.refetch()}>
            {t('superadminDashboard.retry')}
          </Button>
        }
      />
    )
  }
  return <>{children(query.data)}</>
}

/** Plain CSS bar chart (no chart library): one bar per label, value above the bar, accessible summary via aria-label. */
export function BarChart({ values, labels, barClass, ariaLabel }: { values: number[]; labels: string[]; barClass: string; ariaLabel: string }) {
  const max = Math.max(1, ...values)
  return (
    <div role="img" aria-label={ariaLabel} className="flex h-40 items-end gap-1 sm:gap-2">
      {values.map((value, index) => (
        <div key={labels[index] + index} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
          <span className="text-[11px] font-medium tabular-nums text-zinc-700">{value}</span>
          <div
            className={cn('w-full rounded-t', barClass, value === 0 && 'opacity-30')}
            style={{ height: `${Math.max(value === 0 ? 2 : 6, (value / max) * 100 * 0.78)}%` }}
          />
          <span className={cn('w-full truncate text-center text-[10px] text-zinc-500', index % 2 === 1 && 'max-sm:invisible')}>{labels[index]}</span>
        </div>
      ))}
    </div>
  )
}
