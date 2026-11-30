import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import LanguageSwitcher from '../components/LanguageSwitcher'
import { Card } from '../components/ui/card'
import { verifyEmailToken } from '../services/api'
import useAuthStore from '../store/authStore'

type State = 'working' | 'ok' | 'failed' | 'missing'

/** Public page opened from the e-mail link (/verify-email?token=...). Works with or without a session. */
function VerifyEmail() {
  const { t } = useTranslation('auth')
  const [searchParams] = useSearchParams()
  const token = useMemo(() => searchParams.get('token') ?? '', [searchParams])
  const fetchSession = useAuthStore((state) => state.fetchSession)
  const loggedIn = useAuthStore((state) => Boolean(state.user))
  const [state, setState] = useState<State>(token ? 'working' : 'missing')
  const started = useRef(false)

  useEffect(() => {
    if (!token || started.current) return
    started.current = true // React strict mode runs effects twice; the token is single use
    verifyEmailToken(token)
      .then(() => {
        setState('ok')
        void fetchSession() // refresh the session so the banner disappears
      })
      .catch(() => setState('failed'))
  }, [token, fetchSession])

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-zinc-50 px-4 py-20">
      <div className="absolute right-3 top-3 sm:right-4 sm:top-4">
        <LanguageSwitcher />
      </div>
      <Card className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm sm:p-8">
        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">{t('verifyEmail.eyebrow')}</p>
        <h1 className="mt-2 text-2xl font-semibold text-zinc-900">{t('verifyEmail.title')}</h1>
        <div className="mt-4 text-sm" data-testid={`verify-${state}`} role="status">
          {state === 'working' ? <p className="text-zinc-500">{t('verifyEmail.verifying')}</p> : null}
          {state === 'ok' ? <p className="text-emerald-700">{t('verifyEmail.success')}</p> : null}
          {state === 'failed' ? <p className="text-rose-600">{t('verifyEmail.failed')}</p> : null}
          {state === 'missing' ? <p className="text-rose-600">{t('verifyEmail.missingToken')}</p> : null}
        </div>
        {state !== 'working' ? (
          <Link
            to={loggedIn ? '/dashboard' : '/login'}
            className="mt-6 inline-flex h-10 w-full items-center justify-center rounded-xl bg-zinc-900 px-4 text-sm font-semibold text-white hover:bg-zinc-800"
          >
            {loggedIn ? t('verifyEmail.toApp') : t('verifyEmail.toLogin')}
          </Link>
        ) : null}
      </Card>
    </div>
  )
}

export default VerifyEmail
