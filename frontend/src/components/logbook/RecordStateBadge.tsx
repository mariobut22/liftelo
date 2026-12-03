import { useTranslation } from 'react-i18next'

import { cn } from '../../lib/utils'
import { STATE_TONE, daysText } from '../../lib/elevatorRecords'
import type { ElevatorRecord } from '../../services/api'

/** State badge of a record: green Valid, amber Expiring soon, red Expired (+ days), grey No expiry / Replaced by a newer record / Removed. State is derived by the server. */
function RecordStateBadge({ record, className }: { record: Pick<ElevatorRecord, 'state' | 'days_left' | 'superseded' | 'voided_at'>; className?: string }) {
  const { t } = useTranslation('logbook')
  const key = record.voided_at ? 'removed' : record.superseded ? 'superseded' : record.state
  const showDays = !record.voided_at && !record.superseded && record.days_left !== null
  return (
    <span
      data-testid="record-badge"
      data-state={key}
      className={cn('inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium', STATE_TONE[key], className)}
    >
      {t(`state.${key}`)}
      {showDays ? <span className="whitespace-nowrap font-normal opacity-80">· {daysText(t, record.days_left)}</span> : null}
    </span>
  )
}

export default RecordStateBadge
