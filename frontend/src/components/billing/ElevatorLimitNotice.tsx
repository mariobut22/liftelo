import { Gauge } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import useAuthStore from '../../store/authStore'
import { cn } from '../../lib/utils'

type ElevatorLimitNoticeProps = {
  limit: number
  used: number
  /** import: how many elevators the file adds / how many do not fit; omit for a single add */
  requested?: number
  remaining?: number
  over?: number
  className?: string
}

/**
 * Friendly blocking message when the plan's elevator limit is reached (add elevator, import).
 * Admins get an "Upgrade plan" link to Settings > Billing, everyone else is told to ask the administrator.
 */
function ElevatorLimitNotice({ limit, used, requested, remaining, over, className }: ElevatorLimitNoticeProps) {
  const { t } = useTranslation('common')
  const isAdmin = useAuthStore((state) => state.isAdmin())
  const isImport = requested !== undefined

  return (
    <div role="alert" data-testid="elevator-limit-notice" className={cn('rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900', className)}>
      <div className="flex items-start gap-3">
        <Gauge className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-semibold">{t('elevatorLimit.title')}</p>
          <p className="text-sm">
            {isImport
              ? t('elevatorLimit.importBody', { requested, remaining, used, limit, over })
              : used > limit
                ? t('elevatorLimit.bodyOver', { limit, used })
                : t('elevatorLimit.body', { limit, used })}
          </p>
        </div>
      </div>
      <div className="mt-3">
        {isAdmin ? (
          <Link
            to="/dashboard/settings#billing"
            data-testid="elevator-limit-upgrade"
            className="inline-flex h-10 items-center justify-center rounded-xl bg-zinc-900 px-4 text-sm font-semibold text-white hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            {t('elevatorLimit.upgrade')}
          </Link>
        ) : (
          <p className="text-sm font-medium" data-testid="elevator-limit-ask-admin">{t('elevatorLimit.askAdmin')}</p>
        )}
      </div>
    </div>
  )
}

export default ElevatorLimitNotice
