import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { DraftSaveStatus } from '../../hooks/useFormDraft'
import { formatAgeAgo } from '../../lib/relativeTime'

/** "Saved as a draft - 5 s ago" (ticks every 5 s) / small non-blocking hints when the device cannot store the draft. */
function DraftStatus({ status, savedAt }: { status: DraftSaveStatus; savedAt: number | null }) {
  const { t } = useTranslation('drafts')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000)
    return () => window.clearInterval(timer)
  }, [])

  if (status === 'unavailable') {
    return (
      <p className="text-xs text-amber-700" data-testid="draft-status" data-state="unavailable" role="status">
        {t('status.unavailable')}
      </p>
    )
  }
  if (status === 'idle' || savedAt === null) {
    return (
      <p className="text-xs text-zinc-500" data-testid="draft-status" data-state="idle">
        {t('status.autosave')}
      </p>
    )
  }
  const seconds = Math.max(0, Math.round((now - savedAt) / 1000))
  const ago = seconds < 5 ? t('status.justNow') : seconds < 60 ? t('status.secondsAgo', { count: seconds }) : (formatAgeAgo(seconds) ?? t('status.justNow'))
  return (
    <div className="space-y-1" data-testid="draft-status" data-state={status}>
      <p className="text-xs text-zinc-500">{t('status.saved', { ago })}</p>
      {status === 'photosDropped' ? (
        <p className="text-xs text-amber-700" role="status">
          {t('status.photosDropped')}
        </p>
      ) : null}
    </div>
  )
}

export default DraftStatus
