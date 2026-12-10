import { CalendarClock, CheckCircle2, ChevronRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Card } from '../ui/card'
import { useRmsDeadlines } from '../../hooks/queries/useRmsDeadlines'
import { cn } from '../../lib/utils'
import { getLocale } from '../../i18n'

const MAX_ROWS = 6

const TONES = {
  critical: { card: 'border-rose-300 bg-rose-50/60', icon: 'bg-rose-100 text-rose-600', days: 'text-rose-700' },
  warning: { card: 'border-amber-300 bg-amber-50/60', icon: 'bg-amber-100 text-amber-600', days: 'text-amber-700' },
  normal: { card: 'border-zinc-200', icon: 'bg-zinc-100 text-zinc-600', days: 'text-zinc-700' },
  done: { card: 'border-emerald-200', icon: 'bg-emerald-100 text-emerald-600', days: 'text-emerald-700' },
} as const

/**
 * Home card "RMS deadlines": days left in the month, locations still without RMS and locations overdue from last month.
 * Same list for every role (RMS is company-wide). Colour: 7 days left = amber, last 3 days or overdue = red.
 * Rows open the location (where a new RMS is started). Data: GET /api/rms/deadlines.
 */
function RmsDeadlinesCard() {
  const { t, i18n } = useTranslation('dashboard')
  const { t: ta } = useTranslation('assignments')
  const { data } = useRmsDeadlines()

  if (!data || (data.expected === 0 && data.overdue_count === 0)) return null

  const tone = TONES[data.urgency]
  const monthName = (year: number, month: number) =>
    new Date(year, month - 1, 1).toLocaleDateString(getLocale(i18n.language), { month: 'long' })

  if (data.urgency === 'done') {
    return (
      <Card data-testid="rms-deadlines-card" data-urgency="done" className={cn('rounded-2xl border p-4 shadow-sm sm:p-6', tone.card)}>
        <div className="flex items-center gap-3">
          <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full', tone.icon)}>
            <CheckCircle2 className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-zinc-900">{t('rmsDeadlines.title')}</p>
            <p className="text-sm text-zinc-600">{t('rmsDeadlines.allDone')}</p>
          </div>
        </div>
      </Card>
    )
  }

  const overdueById = new Map(data.overdue_locations.map((location) => [location.id, location]))
  const rows = [
    ...data.overdue_locations.map((location) => ({
      id: location.id,
      name: location.name,
      overdueMonth: monthName(location.year, location.month),
      assignee: location.assignee ?? null,
      mine: Boolean(location.assigned_to_me),
    })),
    ...data.missing_locations
      .filter((location) => !overdueById.has(location.id))
      .map((location) => ({
        id: location.id,
        name: location.name,
        overdueMonth: null as string | null,
        assignee: location.assignee ?? null,
        mine: Boolean(location.assigned_to_me),
      })),
  ]
  // "My RMS": the locations assigned to me that still need RMS come first and are highlighted; the rest is secondary (collapsed).
  const mine = data.mine && data.mine.assigned_count > 0 ? data.mine : null
  const mineRows = mine ? rows.filter((row) => row.mine) : []
  const otherRows = mine ? rows.filter((row) => !row.mine) : rows
  const visible = otherRows.slice(0, MAX_ROWS)

  const renderRow = (row: (typeof rows)[number]) => (
    <Link
      key={row.id}
      to={`/dashboard/locations/${row.id}`}
      data-testid={row.mine ? 'rms-deadlines-mine-row' : 'rms-deadlines-row'}
      data-overdue={row.overdueMonth ? 'true' : 'false'}
      data-mine={row.mine ? 'true' : 'false'}
      className={cn(
        'flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border px-3 py-2 text-sm text-zinc-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400',
        row.mine ? 'border-sky-300 bg-sky-50 hover:bg-sky-100/70' : 'border-zinc-200 bg-white hover:bg-zinc-50'
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-zinc-900">{row.name}</span>
        {row.overdueMonth ? (
          <span className="block text-xs text-rose-600">
            {t('rmsDeadlines.overdueFrom', { month: row.overdueMonth })}
          </span>
        ) : null}
        {!row.mine && row.assignee ? (
          <span data-testid="rms-deadlines-assignee" className="block truncate text-xs text-zinc-500">
            {ta('deadlines.assignedTo', { name: row.assignee.name })}
          </span>
        ) : null}
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-zinc-400" />
    </Link>
  )

  return (
    <Card
      data-testid="rms-deadlines-card"
      data-urgency={data.urgency}
      className={cn('rounded-2xl border p-4 shadow-sm sm:p-6', tone.card)}
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full', tone.icon)}>
            <CalendarClock className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-zinc-900">{t('rmsDeadlines.title')}</p>
            <p data-testid="rms-deadlines-days" className={cn('text-sm font-medium', tone.days)}>
              {data.days_left === 0 ? t('rmsDeadlines.lastDay') : t('rmsDeadlines.daysLeft', { count: data.days_left })}
            </p>
            <p data-testid="rms-deadlines-missing" className="text-sm text-zinc-600">
              {data.missing_count > 0
                ? t('rmsDeadlines.missing', { count: data.missing_count })
                : t('rmsDeadlines.noneMissingThisMonth')}
              {data.overdue_count > 0 ? ` · ${t('rmsDeadlines.overdue', { count: data.overdue_count })}` : ''}
            </p>
          </div>
        </div>

        {mine ? (
          <section data-testid="rms-deadlines-mine" data-due={mineRows.length} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-sky-800">{ta('deadlines.mineTitle')}</h3>
              <span data-testid="rms-deadlines-mine-progress" className="text-xs font-medium text-zinc-600">
                {ta('deadlines.mineProgress', { done: mine.done, expected: mine.expected })}
              </span>
            </div>
            {mineRows.length ? (
              mineRows.map(renderRow)
            ) : (
              <p data-testid="rms-deadlines-mine-done" className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden />
                {mine.expected > 0 ? ta('deadlines.mineAllDone') : ta('deadlines.mineNone')}
              </p>
            )}
          </section>
        ) : null}

        {otherRows.length ? (
          mine ? (
            <details data-testid="rms-deadlines-others" className="group space-y-2">
              <summary className="flex min-h-9 cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium text-zinc-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400">
                <span>{ta('deadlines.othersCount', { count: otherRows.length })}</span>
                <ChevronRight className="h-4 w-4 shrink-0 text-zinc-400 transition-transform group-open:rotate-90" aria-hidden />
              </summary>
              <div className="space-y-2 pt-2">
                {visible.map(renderRow)}
                {otherRows.length > MAX_ROWS ? (
                  <Link
                    to="/dashboard/rms-overview"
                    data-testid="rms-deadlines-more"
                    className="inline-flex min-h-9 items-center text-xs font-medium text-zinc-500 underline-offset-2 hover:text-zinc-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                  >
                    {t('rmsDeadlines.more', { count: otherRows.length - MAX_ROWS })}
                  </Link>
                ) : null}
              </div>
            </details>
          ) : (
            <div className="space-y-2">
              {visible.map(renderRow)}
              {otherRows.length > MAX_ROWS ? (
                <Link
                  to="/dashboard/rms-overview"
                  data-testid="rms-deadlines-more"
                  className="inline-flex min-h-9 items-center text-xs font-medium text-zinc-500 underline-offset-2 hover:text-zinc-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                >
                  {t('rmsDeadlines.more', { count: otherRows.length - MAX_ROWS })}
                </Link>
              ) : null}
            </div>
          )
        ) : null}
      </div>
    </Card>
  )
}

export default RmsDeadlinesCard
