import { LogoLockupDark } from '../components/Logo'
import { useMemo, useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'

import api, { ApiError } from '../services/api'
import GoogleIcon from '../components/GoogleIcon'
import LanguageSwitcher from '../components/LanguageSwitcher'
import useAuthStore from '../store/authStore'
import { Trans, useTranslation } from 'react-i18next'
import { normalizeLanguage } from '../i18n'
import LegalConsent from '../components/legal/LegalConsent'
import { useLegalAcceptanceEnabled } from '../hooks/useLegalConfig'
import useBetaMode from '../hooks/useBetaMode'
import { legalUrl } from '../config/legal'
import { WELCOME_FLAG } from '../components/onboarding/SignupWelcomeCard'

const inputClass =
  'w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-base text-slate-900 shadow-sm focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-200 sm:py-2.5 sm:text-sm'
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

function Register() {
  const { t, i18n } = useTranslation()

  const navigate = useNavigate()
  const location = useLocation()
  const fetchSession = useAuthStore((state) => state.fetchSession)
  const fetchCompanies = useAuthStore((state) => state.fetchCompanies)
  const query = useMemo(() => new URLSearchParams(location.search), [location.search])
  const oauthProvider = query.get('oauth_provider')
  const oauthEmail = query.get('oauth_email') || ''
  const oauthName = query.get('oauth_name') || ''
  const oauthError = query.get('oauth_error')
  const oauthErrorByCode: Record<string, string> = {
    google_auth_denied: t('auth:login.googleSignWasCancelled'),
    google_state_mismatch: t('auth:login.googleSignNotValidTry'),
    google_state_expired: t('auth:login.googleSignHasExpiredStart'),
    google_claims_invalid: t('auth:login.googleAccountCannotVerifiedLiftelo'),
    google_account_inactive: t('auth:login.userAccountInactive'),
    signup_rate_limited: t('auth:register.googleSignupRateLimited'),
    signup_email_not_allowed: t('auth:register.googleSignupEmailNotAllowed'),
    terms_required: t('auth:register.googleAcceptFirst'),
  }
  const oauthErrorMessage = oauthError ? oauthErrorByCode[oauthError] || t('auth:login.googleSignFailedTryAgain') : null
  const [companyName, setCompanyName] = useState('')
  const [fullName, setFullName] = useState(oauthName)
  const [email, setEmail] = useState(oauthEmail)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [honeypot, setHoneypot] = useState('')
  const [acceptTerms, setAcceptTerms] = useState(false)
  const { beta } = useBetaMode()
  const { enabled: termsEnabled, ready: termsReady } = useLegalAcceptanceEnabled()
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(null)

    // Own, translated checks (the browser's native messages follow the OS language, not the app language)
    if (!companyName.trim() || !fullName.trim() || !email.trim() || !password) {
      setError(t('auth:register.errorMissing'))
      return
    }
    if (!EMAIL_PATTERN.test(email.trim())) {
      setError(t('auth:register.errorEmail'))
      return
    }
    if (password.length < 8) {
      setError(t('auth:register.errorPassword'))
      return
    }
    if (termsEnabled && !acceptTerms) {
      setError(t('auth:register.errorTerms'))
      return
    }

    setSubmitting(true)
    try {
      await api.post('/api/signup', {
        company_name: companyName.trim(),
        full_name: fullName.trim(),
        email: email.trim(),
        password,
        accept_terms: termsEnabled && acceptTerms,
        language: normalizeLanguage(i18n.language),
        hp_website: honeypot,
      })

      try {
        window.sessionStorage.setItem(WELCOME_FLAG, '1') // Home shows the short welcome once
      } catch {
        // storage blocked: the welcome card is optional
      }
      await fetchSession()
      await fetchCompanies()
      navigate('/welcome', { replace: true })
    } catch (requestError) {
      const fallback = t('auth:register.registrationFailedCheckDetailsTry')
      // ApiError messages are already translated (by backend error code)
      setError(requestError instanceof ApiError && requestError.code ? requestError.message : fallback)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="relative flex min-h-screen items-start justify-center bg-slate-50 px-4 pb-10 pt-16 sm:items-center sm:py-20">
      <div className="absolute right-3 top-3 sm:right-4 sm:top-4">
        <LanguageSwitcher />
      </div>
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-lg sm:p-8">
        <div className="mb-6 text-center">
          <LogoLockupDark className="mx-auto h-11 w-auto" />
          <p className="mt-3 text-lg font-semibold text-slate-900" data-testid="register-value-line">
            {t(beta ? 'auth:register.valueLineBeta' : 'auth:register.valueLine')}
          </p>
          <p className="mt-1 text-sm text-slate-500">{t(beta ? 'auth:register.valueSubBeta' : 'auth:register.valueSub')}</p>
        </div>

        {oauthProvider ? (
          <div className="mb-5 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-800">
            {oauthProvider === 'google'
              ? t('auth:register.googleAccountWasNotFound')
              : t('auth:register.appleAccountWasNotFound')}
          </div>
        ) : null}

        {oauthErrorMessage ? (
          <div role="alert" data-testid="register-oauth-error" className="mb-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-600">
            {oauthErrorMessage}
          </div>
        ) : null}

        {termsEnabled ? (
          <div className="mb-5" data-testid="register-consent">
            <LegalConsent checked={acceptTerms} onChange={setAcceptTerms} />
          </div>
        ) : null}

        <div className="mb-5 space-y-3" data-testid="register-google">
          <button
            type="button"
            disabled={termsEnabled && !acceptTerms}
            onClick={() => {
              window.location.href = `/api/auth/google/start?mode=signup&lang=${encodeURIComponent(normalizeLanguage(i18n.language))}${termsEnabled ? '&accept_terms=1' : ''}&return_to=${encodeURIComponent('/onboarding')}`
            }}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 sm:py-2.5"
          >
            <GoogleIcon />
            {t('auth:login.continueGoogle')}
          </button>
          {termsEnabled ? null : (
          <p className="text-center text-xs text-slate-500">
            <Trans
              i18nKey="auth:register.googleTermsNotice"
              components={{
                terms: <a href={legalUrl('terms', i18n.language)} target="_blank" rel="noopener noreferrer" className="font-medium text-slate-700 underline underline-offset-2" />,
                privacy: <a href={legalUrl('privacy', i18n.language)} target="_blank" rel="noopener noreferrer" className="font-medium text-slate-700 underline underline-offset-2" />,
              }}
            />
          </p>
          )}
          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <span className="w-full border-t border-slate-200" />
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-white px-2 text-slate-400">{t('auth:login.or')}</span>
            </div>
          </div>
        </div>

        <form className="space-y-4 sm:space-y-5" onSubmit={handleSubmit} noValidate>
          <div className="space-y-1.5">
            <label className="text-sm font-medium text-slate-700" htmlFor="company_name">
              {t('common:labels.companyName')}
            </label>
            <input
              id="company_name"
              name="company_name"
              autoComplete="organization"
              maxLength={120}
              value={companyName}
              onChange={(event) => setCompanyName(event.target.value)}
              className={inputClass}
              required
            />
            <p className="text-xs text-slate-500">{t('auth:register.companyNameHint')}</p>
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium text-slate-700" htmlFor="full_name">
              {t('auth:register.fullName')}
            </label>
            <input
              id="full_name"
              name="full_name"
              autoComplete="name"
              maxLength={120}
              value={fullName}
              onChange={(event) => setFullName(event.target.value)}
              className={inputClass}
              required
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium text-slate-700" htmlFor="email">
              {t('common:labels.email')}
            </label>
            <input
              id="email"
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              maxLength={254}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              readOnly={Boolean(oauthEmail)}
              className={inputClass}
              required
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium text-slate-700" htmlFor="password">
              {t('common:labels.password')}
            </label>
            <div className="relative">
              <input
                id="password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                minLength={8}
                maxLength={200}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className={`${inputClass} pr-12`}
                required
              />
              <button
                type="button"
                onClick={() => setShowPassword((value) => !value)}
                aria-label={showPassword ? t('auth:register.hidePassword') : t('auth:register.showPassword')}
                aria-pressed={showPassword}
                data-testid="toggle-password"
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-r-xl text-slate-500 hover:text-slate-900"
              >
                {showPassword ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
              </button>
            </div>
            <p className="text-xs text-slate-500">{t('auth:register.passwordHint')}</p>
          </div>

          {/* Honeypot: invisible to people (off-screen, not focusable, ignored by assistive tech); bots fill it and are dropped silently */}
          <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}>
            <input
              id="hp_website"
              name="hp_website"
              type="text"
              tabIndex={-1}
              autoComplete="off"
              value={honeypot}
              onChange={(event) => setHoneypot(event.target.value)}
            />
          </div>

          {error ? (
            <div role="alert" data-testid="register-error" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-600">
              {error}
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting || !termsReady || (termsEnabled && !acceptTerms)}
            className="flex w-full items-center justify-center rounded-xl bg-slate-900 px-4 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-70 sm:py-2.5"
          >
            {submitting ? t('auth:register.registering') : t('auth:common.register')}
          </button>

          <p className="text-center text-xs text-slate-500">{t(beta ? 'auth:register.trustLineBeta' : 'auth:register.trustLine')}</p>

          <div className="text-center text-sm text-slate-600">
            {t('auth:register.alreadyHaveAccount')}{' '}
            <button
              type="button"
              onClick={() => navigate('/login')}
              className="font-semibold text-slate-900 underline underline-offset-2"
            >
              {t('auth:common.signIn')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export default Register
