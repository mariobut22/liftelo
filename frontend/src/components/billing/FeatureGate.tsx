import type { ReactNode } from 'react'
import { Lock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import usePlanFeatures from '../../hooks/usePlanFeatures'
import type { PlanFeature } from '../../lib/planFeatures'
import useAuthStore from '../../store/authStore'

type FeatureGateProps = {
  feature: PlanFeature
  children: ReactNode
  /** `hide` renders nothing, `compact` a small inline note, default a full card */
  mode?: 'card' | 'compact' | 'hide'
}

/** Message "Available from <plan>" + link to the plans (admins) for a feature the company plan does not include. */
export function FeatureLockedNotice({ feature, compact = false }: { feature: PlanFeature; compact?: boolean }) {
  const { t } = useTranslation('plans')
  const { minPlan } = usePlanFeatures()
  const isAdmin = useAuthStore((state) => state.user?.role === 'admin')
  const plan = t(`planNames.${minPlan(feature)}`, { defaultValue: minPlan(feature) })

  return (
    <div
      role="status"
      data-testid="feature-locked"
      data-feature={feature}
      className={`flex items-start gap-3 rounded-xl border border-zinc-200 bg-white text-zinc-700 shadow-sm ${compact ? 'p-3' : 'mx-auto max-w-xl p-6'}`}
    >
      <Lock className="mt-0.5 h-5 w-5 shrink-0 text-zinc-400" aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-semibold text-zinc-900">{t(`features.${feature}`)}</p>
        <p className="text-sm">{t('availableFrom', { plan })}</p>
        <p className="text-xs text-zinc-500">{t('dataKept')}</p>
        {isAdmin ? (
          <Link to="/dashboard/settings#billing" className="inline-block pt-1 text-sm font-medium text-zinc-900 underline">
            {t('seePlans')}
          </Link>
        ) : (
          <p className="pt-1 text-xs text-zinc-500">{t('askAdmin')}</p>
        )}
      </div>
    </div>
  )
}

/** Renders children when the company plan has the feature; otherwise the upgrade message (or nothing). */
function FeatureGate({ feature, children, mode = 'card' }: FeatureGateProps) {
  const { has } = usePlanFeatures()
  if (has(feature)) return <>{children}</>
  if (mode === 'hide') return null
  return <FeatureLockedNotice feature={feature} compact={mode === 'compact'} />
}

export default FeatureGate
