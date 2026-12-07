import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Badge } from '../ui/badge'
import { RmsStatusBadge } from '../locations/profile/ProfileParts'
import WarrantyBadge from '../warranties/WarrantyBadge'
import { useFormat } from '../../lib/format'
import { statusLabel } from '../../lib/statusLabels'
import { formatYmd } from '../../lib/warranties'
import { rmsLabel } from '../../lib/rmsLabel'
import { cn } from '../../lib/utils'
import type { ElevatorLogbook } from '../../services/api'

type Sections = ElevatorLogbook['sections']

const rowClass =
  'block min-w-0 space-y-1.5 rounded-lg border border-zinc-200 bg-zinc-50 p-3 transition-colors hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400'

const SEVERITY_TONE: Record<string, string> = {
  out_of_service: 'border-rose-200 bg-rose-50 text-rose-700',
  in_service: 'border-amber-200 bg-amber-50 text-amber-800',
  recommendation: 'border-zinc-200 bg-zinc-100 text-zinc-600',
}

/** RMS visits of this elevator (newest first): date, status, technician, comment; each row opens the RMS record. */
export function RmsHistory({ items }: { items: Sections['rms']['items'] }) {
  const { t, i18n } = useTranslation('logbook')
  return (
    <ul className="space-y-3" data-testid="logbook-rms-list">
      {items.map((row) => (
        <li key={row.id}>
          <Link to={`/dashboard/rms/${row.id}`} className={rowClass} data-testid="logbook-rms-row" data-id={row.id}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-zinc-900" data-testid="logbook-rms-label">{rmsLabel(row.effective_date)} · {formatYmd(row.effective_date, i18n.language)}</span>
              <RmsStatusBadge status={row.status} t={t} />
            </div>
            {row.technician_name ? <p className="text-xs text-zinc-600">{t('row.rmsBy', { name: row.technician_name })}</p> : null}
            {row.comment ? <p className="whitespace-pre-line break-words text-xs text-zinc-500">{row.comment}</p> : null}
          </Link>
        </li>
      ))}
    </ul>
  )
}

/** Interventions that include this elevator: date, type, technicians, status, description / comment. */
export function InterventionHistory({ items }: { items: Sections['interventions']['items'] }) {
  const { t, i18n } = useTranslation('logbook')
  return (
    <ul className="space-y-3" data-testid="logbook-intervention-list">
      {items.map((row) => (
        <li key={row.id}>
          <Link to={`/dashboard/interventions/${row.id}`} className={rowClass} data-testid="logbook-intervention-row" data-id={row.id}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-zinc-900">{formatYmd(row.date, i18n.language)}</span>
              {row.type ? <Badge variant="secondary">{t(`interventionType.${row.type}`, { defaultValue: row.type })}</Badge> : null}
              <RmsStatusBadge status={row.status} t={t} />
            </div>
            {row.technician ? (
              <p className="text-xs text-zinc-600">{t('row.interventionBy', { name: [row.technician, row.second_technician].filter(Boolean).join(', ') })}</p>
            ) : null}
            {row.description ? <p className="whitespace-pre-line break-words text-xs text-zinc-600">{row.description}</p> : null}
            {row.comment ? <p className="whitespace-pre-line break-words text-xs text-zinc-500">{row.comment}</p> : null}
          </Link>
        </li>
      ))}
    </ul>
  )
}

/** Faults / findings of this elevator (open first). The state is derived by the server. */
export function FindingHistory({ items }: { items: Sections['findings']['items'] }) {
  const { t } = useTranslation('logbook')
  const format = useFormat()
  return (
    <ul className="space-y-3" data-testid="logbook-finding-list">
      {items.map((row) => (
        <li key={row.id}>
          <Link to={`/dashboard/findings?id=${row.id}`} className={rowClass} data-testid="logbook-finding-row" data-id={row.id} data-state={row.state}>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={cn('inline-flex rounded-full border px-2.5 py-1 text-xs font-medium', SEVERITY_TONE[row.severity] ?? SEVERITY_TONE.recommendation)}>
                {t(`severity.${row.severity}`, { defaultValue: row.severity })}
              </span>
              <Badge variant={row.state === 'resolved' ? 'secondary' : 'outline'}>{t(`findingState.${row.state}`, { defaultValue: row.state })}</Badge>
              <span className="text-xs text-zinc-500">{format.formatDate(row.created_at)}</span>
              {row.state !== 'resolved' ? <span className="text-xs text-zinc-500">· {t('row.findingOpenDays', { count: row.days_open })}</span> : null}
            </div>
            <p className="whitespace-pre-line break-words text-sm text-zinc-800">{row.description}</p>
          </Link>
        </li>
      ))}
    </ul>
  )
}

/** Work orders that include this elevator. */
export function WorkOrderHistory({ items }: { items: Sections['work_orders']['items'] }) {
  const { t, i18n } = useTranslation('logbook')
  const { t: tc } = useTranslation()
  return (
    <ul className="space-y-3" data-testid="logbook-workorder-list">
      {items.map((row) => (
        <li key={row.id}>
          <Link to={`/dashboard/work-orders/${row.id}`} className={rowClass} data-testid="logbook-workorder-row" data-id={row.id}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-zinc-900">{t('row.workOrder', { id: row.id })}</span>
              <Badge variant="secondary">{statusLabel(tc, row.status)}</Badge>
            </div>
            <p className="text-xs text-zinc-600">
              {[row.issued_date ? t('row.issued', { date: formatYmd(row.issued_date, i18n.language) }) : null, row.due_date ? t('row.due', { date: formatYmd(row.due_date, i18n.language) }) : null]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {row.general_comment ? <p className="whitespace-pre-line break-words text-xs text-zinc-500">{row.general_comment}</p> : null}
          </Link>
        </li>
      ))}
    </ul>
  )
}

/** Warranties of this elevator (managed on the location's Warranties tab). */
export function WarrantyHistory({ items, locationId }: { items: Sections['warranties']['items']; locationId: number }) {
  const { t, i18n } = useTranslation('logbook')
  return (
    <ul className="space-y-3" data-testid="logbook-warranty-list">
      {items.map((row) => (
        <li key={row.id}>
          <Link to={`/dashboard/locations/${locationId}?warranty=${row.id}#warranties`} className={rowClass} data-testid="logbook-warranty-row" data-id={row.id}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words text-sm font-semibold text-zinc-900">{row.title}</span>
              <WarrantyBadge warranty={row} />
            </div>
            <p className="text-xs text-zinc-600">
              {[t('row.installed', { date: formatYmd(row.installed_on, i18n.language) }), t('row.warrantyUntil', { date: formatYmd(row.end_date, i18n.language) }), row.supplier ? t('row.supplier', { value: row.supplier }) : null]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </Link>
        </li>
      ))}
    </ul>
  )
}
