import { MoreHorizontal, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import RecordStateBadge from './RecordStateBadge'
import { recordName } from '../../lib/elevatorRecords'
import { formatYmd } from '../../lib/warranties'
import { cn } from '../../lib/utils'
import type { ElevatorRecord } from '../../services/api'

type Props = {
  records: ElevatorRecord[]
  canVoid: (record: ElevatorRecord) => boolean
  onVoid: (record: ElevatorRecord) => void
  /** Record to highlight (deep link from the reminder notification: ?record=ID). */
  highlightId?: number | null
}

const performedKey = (record: ElevatorRecord) =>
  record.record_type === 'fire_extinguisher' ? 'row.renewed' : record.record_type === 'replaced_part' ? 'row.replaced' : 'row.performed'

/** List of records of one kind (inspections, extinguishers, replaced parts, other) with state badges and a "remove" (void) menu where allowed. */
function RecordList({ records, canVoid, onVoid, highlightId = null }: Props) {
  const { t, i18n } = useTranslation('logbook')
  return (
    <ul className="space-y-3" data-testid="record-list">
      {records.map((record) => {
        const removed = Boolean(record.voided_at)
        const name = recordName(t, record)
        const details = [
          t(performedKey(record), { date: formatYmd(record.performed_on, i18n.language) }),
          record.valid_until ? t('row.until', { date: formatYmd(record.valid_until, i18n.language) }) : null,
        ].filter(Boolean)
        const extra = [
          record.performed_by ? t('row.by', { value: record.performed_by }) : null,
          record.document_ref ? t('row.document', { value: record.document_ref }) : null,
          record.created_by_name ? t('row.addedBy', { name: record.created_by_name }) : null,
        ].filter(Boolean)
        return (
          <li
            key={record.id}
            data-testid="record-row"
            data-record-id={record.id}
            data-type={record.record_type}
            data-state={removed ? 'removed' : record.superseded ? 'superseded' : record.state}
            data-highlight={highlightId === record.id ? 'true' : undefined}
            className={cn(
              'rounded-lg border border-zinc-200 bg-zinc-50 p-3',
              highlightId === record.id && 'ring-2 ring-sky-400',
              (removed || record.superseded) && 'opacity-70'
            )}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1.5">
                <p className={cn('break-words text-sm font-semibold text-zinc-900', removed && 'line-through')}>{name}</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <RecordStateBadge record={record} />
                  {record.result ? (
                    <span
                      data-testid="record-result-badge"
                      data-result={record.result}
                      className={cn(
                        'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
                        record.result === 'passed'
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                          : record.result === 'failed'
                            ? 'border-rose-200 bg-rose-50 text-rose-700'
                            : 'border-amber-200 bg-amber-50 text-amber-800'
                      )}
                    >
                      {t(`result.${record.result}`)}
                    </span>
                  ) : null}
                </div>
                <p className="text-xs text-zinc-600">{details.join(' · ')}</p>
                {extra.length > 0 ? <p className="break-words text-xs text-zinc-500">{extra.join(' · ')}</p> : null}
                {record.notes ? <p className="whitespace-pre-line break-words text-xs text-zinc-500">{record.notes}</p> : null}
              </div>
              {!removed && canVoid(record) ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" className="h-11 w-11 shrink-0 p-0" aria-label={t('actions.menu', { title: name })} data-testid="record-menu">
                      <MoreHorizontal className="h-5 w-5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem className="min-h-11 gap-2 text-rose-700" onSelect={() => onVoid(record)} data-testid="record-remove">
                      <Trash2 className="h-4 w-4" />
                      {t('actions.remove')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

export default RecordList
