import { Lock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '../ui/button'
import { companyExportUrl } from '../../services/api'

type LockedAccountCardProps = {
  reason: 'trial_expired' | 'subscription_inactive' | null | undefined
  /** scrolls to / highlights the plan cards (Subscribe) */
  onSubscribe: () => void
}

/**
 * Shown in Settings > Subscription while the workspace is locked (trial over or subscription not active): says plainly that the
 * account is read-only, and offers the two ways forward: Subscribe, or export all data (the export works while locked).
 */
function LockedAccountCard({ reason, onSubscribe }: LockedAccountCardProps) {
  const { t } = useTranslation('settings')

  const startExport = () => {
    // plain browser download (streams to disk, session cookie goes along); rate limiting is enforced by the server
    const link = document.createElement('a')
    link.href = companyExportUrl()
    link.download = ''
    document.body.appendChild(link)
    link.click()
    link.remove()
    toast.success(t('dataExport.started'))
  }

  return (
    <div
      role="alert"
      data-testid="locked-account-card"
      className="mb-6 rounded-xl border border-rose-200 bg-rose-50 p-4 text-rose-800 sm:p-5"
    >
      <div className="flex items-start gap-3">
        <Lock className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <p className="text-base font-semibold">{t('billing.lockedTitle')}</p>
          <p className="text-sm">{reason === 'trial_expired' ? t('billing.lockedTrialBody') : t('billing.lockedInactiveBody')}</p>
          <p className="text-xs opacity-80">{t('billing.exportHint')}</p>
        </div>
      </div>
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <Button onClick={onSubscribe} data-testid="locked-subscribe">
          {t('billing.subscribe')}
        </Button>
        <Button variant="outline" onClick={startExport} data-testid="locked-export" className="border-current bg-white/70 text-current hover:bg-white">
          {t('billing.exportData')}
        </Button>
      </div>
    </div>
  )
}

export default LockedAccountCard
