import { useState } from 'react'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import useBetaMode from '../../hooks/useBetaMode'

const DISMISS_KEY = 'liftelo.beta-banner.dismissed'

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_KEY) === '1'
  } catch {
    return false
  }
}

/** Dismissible notice (remembered per browser): Liftelo is a free beta, billing starts only after an announcement 30+ days ahead. */
export default function BetaBanner() {
  const { t } = useTranslation('common')
  const { beta } = useBetaMode()
  const [dismissed, setDismissed] = useState(readDismissed)
  if (!beta || dismissed) return null

  const dismiss = () => {
    try {
      window.localStorage.setItem(DISMISS_KEY, '1')
    } catch {
      // storage unavailable: hide for this page view only
    }
    setDismissed(true)
  }

  return (
    <div
      data-testid="beta-banner"
      className="mb-4 flex items-start justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
    >
      <span>{t('beta.banner')}</span>
      <button
        type="button"
        onClick={dismiss}
        aria-label={t('beta.dismiss')}
        className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md text-emerald-800 hover:bg-emerald-100"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
