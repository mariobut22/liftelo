import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import useBetaMode from '../../hooks/useBetaMode'
import BetaInfoDialog from './BetaInfoDialog'

/** Tiny muted "Beta" chip next to the logo (only while BETA_MODE is on). Hover = native tooltip; click / tap = info dialog. */
export default function BetaBadge({ className = '' }: { className?: string }) {
  const { t } = useTranslation('common')
  const { beta } = useBetaMode()
  const [open, setOpen] = useState(false)
  if (!beta) return null
  return (
    <>
      <button
        type="button"
        data-testid="beta-badge"
        title={t('beta.text')}
        onClick={() => setOpen(true)}
        className={`inline-flex items-center rounded-full border border-zinc-500/40 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-zinc-400 hover:text-zinc-200 ${className}`}
      >
        {t('beta.badge')}
      </button>
      <BetaInfoDialog open={open} onClose={() => setOpen(false)} />
    </>
  )
}
