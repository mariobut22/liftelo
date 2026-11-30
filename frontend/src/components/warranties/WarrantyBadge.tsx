import { useTranslation } from 'react-i18next'

import { cn } from '../../lib/utils'
import { STATE_TONE, daysText } from '../../lib/warranties'
import type { Warranty } from '../../services/api'

/** State badge of a warranty: green Active (+ days left), amber Expiring soon (+ days left), grey Expired. State is derived by the server. */
function WarrantyBadge({ warranty, className }: { warranty: Pick<Warranty, 'state' | 'days_left' | 'voided_at'>; className?: string }) {
  const { t } = useTranslation('warranties')
  if (warranty.voided_at) {
    return (
      <span data-testid="warranty-badge" data-state="removed" className={cn('inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium', STATE_TONE.expired, className)}>
        {t('state.removed')}
      </span>
    )
  }
  return (
    <span
      data-testid="warranty-badge"
      data-state={warranty.state}
      className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium', STATE_TONE[warranty.state], className)}
    >
      {t(`state.${warranty.state}`)}
      {warranty.state !== 'expired' ? <span className="font-normal opacity-80">· {daysText(t, warranty.days_left)}</span> : null}
    </span>
  )
}

export default WarrantyBadge
