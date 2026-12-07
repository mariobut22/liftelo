import { BookOpen, ChevronRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Card } from '../ui/card'
import RecordStateBadge from '../logbook/RecordStateBadge'
import { useElevatorRecordSummary } from '../../hooks/queries/useElevatorLogbook'
import { recordName } from '../../lib/elevatorRecords'
import { cn } from '../../lib/utils'
import { formatYmd } from '../../lib/warranties'
import { setCtx, unitOptionLabel } from '../../lib/units'

/**
 * Home card "Elevator deadlines" (all roles): service logbook records (annual inspections, extinguishers, other) that expire soon or
 * have expired; rows open the elevator's logbook. Hidden while the company has no records (or the feature is not available yet).
 * Data: GET /api/elevator-records/summary (this call also creates the lazy 30-day admin reminders).
 */
function ElevatorRecordsCard() {
  const { t, i18n } = useTranslation('logbook')
  const { data } = useElevatorRecordSummary()
  if (!data || data.total === 0) return null
  const alarm = data.expired > 0
  const warn = data.expiring > 0

  return (
    <Card
      data-testid="records-card"
      data-expiring={data.expiring}
      data-expired={data.expired}
      className={cn('rounded-2xl border p-4 shadow-sm sm:p-6', alarm ? 'border-rose-300 bg-rose-50/60' : warn ? 'border-amber-300 bg-amber-50/60' : 'border-zinc-200')}
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full', alarm ? 'bg-rose-100 text-rose-600' : warn ? 'bg-amber-100 text-amber-600' : 'bg-zinc-100 text-zinc-600')}>
            <BookOpen className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-zinc-900">{t('home.title', { context: setCtx(data.urgent) })}</p>
            <p data-testid="records-headline" className={cn('text-sm font-medium', alarm ? 'text-rose-700' : warn ? 'text-amber-700' : 'text-zinc-700')}>
              {alarm ? t('home.expired', { count: data.expired }) : warn ? t('home.expiring', { count: data.expiring }) : t('home.allValid')}
            </p>
            <p className="text-xs text-zinc-500">{t('home.summary', { valid: data.valid, expiring: data.expiring, expired: data.expired })}</p>
          </div>
        </div>
        {data.urgent.length > 0 ? (
          <div className="space-y-2">
            {data.urgent.map((record) => (
              <Link
                key={record.id}
                to={`/dashboard/elevators/${record.elevator_id}/logbook?record=${record.id}`}
                data-testid="records-row"
                className="flex min-h-11 min-w-0 items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700 transition-colors hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-zinc-900">{recordName(t, record)}</span>
                  <span className="block truncate text-xs text-zinc-500">
                    {[unitOptionLabel(t, { label: record.elevator_label, unit_type: record.unit_type }), record.location_name].filter(Boolean).join(' · ')} · {t('home.until', { date: formatYmd(record.valid_until, i18n.language) })}
                  </span>
                </span>
                <RecordStateBadge record={record} className="shrink-0" />
                <ChevronRight className="h-4 w-4 shrink-0 text-zinc-400" />
              </Link>
            ))}
          </div>
        ) : null}
      </div>
    </Card>
  )
}

export default ElevatorRecordsCard
