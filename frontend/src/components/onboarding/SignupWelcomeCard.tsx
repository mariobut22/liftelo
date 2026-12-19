import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Card } from '../ui/card'
import useBillingCurrent from '../../hooks/queries/useBillingCurrent'
import useBetaMode from '../../hooks/useBetaMode'
import useAuthStore from '../../store/authStore'
import { getLocale } from '../../i18n'

export const WELCOME_FLAG = 'liftelo.signup-welcome'

const readFlag = () => {
  try {
    return window.sessionStorage.getItem(WELCOME_FLAG) === '1'
  } catch {
    return false
  }
}

/**
 * Short welcome right after self-service signup (Register sets the sessionStorage flag): trial end date + "no card needed".
 * Sits above the first-run guide (GetStartedCard) on Home; dismissed per session, never shown to returning users.
 */
function SignupWelcomeCard() {
  const { t } = useTranslation('dashboard')
  const billing = useBillingCurrent().data
  const { beta } = useBetaMode()
  const name = useAuthStore((state) => state.user?.full_name || state.user?.email || '')
  const [visible, setVisible] = useState(readFlag)

  if (!visible) return null

  const trialEnds = billing?.subscription?.status === 'trial' ? billing.subscription.trial_ends_at : null
  const dismiss = () => {
    try {
      window.sessionStorage.removeItem(WELCOME_FLAG)
    } catch {
      // ignore
    }
    setVisible(false)
  }

  return (
    <Card data-testid="signup-welcome" className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-base font-semibold text-emerald-900">{t('signupWelcome.title', { name })}</p>
          <p className="text-sm text-emerald-800">
            {beta
              ? t('signupWelcome.bodyBeta')
              : trialEnds
              ? t('signupWelcome.body', { date: new Date(trialEnds).toLocaleDateString(getLocale()) })
              : t('signupWelcome.bodyNoDate')}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={dismiss} className="border-emerald-300 bg-white/70 text-emerald-900 hover:bg-white">
          {t('signupWelcome.dismiss')}
        </Button>
      </div>
    </Card>
  )
}

export default SignupWelcomeCard
