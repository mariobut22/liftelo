import { useTranslation } from 'react-i18next'

import useBetaMode from '../../hooks/useBetaMode'

/** Small permanent "BETA" label next to the logo while the server runs in BETA_MODE. */
export default function BetaBadge({ className = '' }: { className?: string }) {
  const { t } = useTranslation('common')
  const { beta } = useBetaMode()
  if (!beta) return null
  return (
    <span
      data-testid="beta-badge"
      title={t('beta.badgeTitle')}
      className={`inline-flex items-center rounded-full border border-emerald-400/60 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-500 ${className}`}
    >
      {t('beta.badge')}
    </span>
  )
}
