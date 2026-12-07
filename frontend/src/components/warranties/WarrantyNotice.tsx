import { ShieldCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { formatYmd } from '../../lib/warranties'
import { unitCtx } from '../../lib/units'
import type { Warranty } from '../../services/api'

/**
 * Info notice inside the RMS / intervention form: the elevator being reported has a warranty in force, so a repair may be
 * covered (avoids unbilled / unwarranted work). Informational only, never blocks the form. Renders nothing without warranties.
 */
function WarrantyNotice({ warranties, elevatorLabel, unit }: { warranties: Warranty[]; elevatorLabel: string; unit?: { unit_type?: string | null } | null }) {
  const { t, i18n } = useTranslation('warranties')
  if (warranties.length === 0) return null
  return (
    <div
      data-testid="warranty-notice"
      data-elevator={elevatorLabel}
      className="w-full basis-full space-y-1 rounded-lg border border-sky-200 bg-sky-50/70 p-3"
    >
      {warranties.map((warranty) => (
        <p key={warranty.id} data-testid="warranty-notice-line" className="flex items-start gap-2 break-words text-sm text-zinc-800">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-sky-600" aria-hidden />
          <span>{t('notice.active', { title: warranty.title, date: formatYmd(warranty.end_date, i18n.language), context: unitCtx(unit) })}</span>
        </p>
      ))}
    </div>
  )
}

export default WarrantyNotice
