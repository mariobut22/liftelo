import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import LanguageSwitcher from '../components/LanguageSwitcher'
import { Card } from '../components/ui/card'
import { Button } from '../components/ui/button'
import { resetPasswordWithToken } from '../services/api'

/** Public page opened from the one-time link an admin created for a user (POST /api/company-users/:id/reset-link). */
function ResetPassword() {
  const { t } = useTranslation('auth')
  const [searchParams] = useSearchParams()
  const token = useMemo(() => searchParams.get('token') ?? '', [searchParams])
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(null)
    if (!token) {
      setError(t('resetPassword.tokenMissing'))
      return
    }
    if (password.length < 8) {
      setError(t('resetPassword.tooShort'))
      return
    }
    if (password !== confirm) {
      setError(t('resetPassword.mismatch'))
      return
    }
    setSubmitting(true)
    try {
      await resetPasswordWithToken({ token, new_password: password })
      setDone(true)
      toast.success(t('resetPassword.success'))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('resetPassword.tokenMissing'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-zinc-50 px-4 py-20">
      <div className="absolute right-3 top-3 sm:right-4 sm:top-4">
        <LanguageSwitcher />
      </div>
      <Card className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm sm:p-8">
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">{t('resetPassword.eyebrow')}</p>
          <h1 className="text-2xl font-semibold text-zinc-900">{t('resetPassword.title')}</h1>
          {!done ? <p className="text-sm text-zinc-500">{t('resetPassword.description')}</p> : null}
        </div>
        {done ? (
          <div className="mt-6 space-y-4" data-testid="reset-done">
            <p className="text-sm text-emerald-700">{t('resetPassword.success')}</p>
            <Link to="/login" className="inline-flex h-10 w-full items-center justify-center rounded-xl bg-zinc-900 px-4 text-sm font-semibold text-white hover:bg-zinc-800">
              {t('resetPassword.toLogin')}
            </Link>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-6 space-y-4">
            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase text-zinc-400" htmlFor="reset-password">
                {t('resetPassword.passwordLabel')}
              </label>
              <input
                id="reset-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
              />
            </div>
            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase text-zinc-400" htmlFor="reset-confirm">
                {t('resetPassword.confirmLabel')}
              </label>
              <input
                id="reset-confirm"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
              />
            </div>
            {error ? (
              <p className="text-sm text-rose-600" role="alert" data-testid="reset-error">
                {error}
              </p>
            ) : null}
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? t('resetPassword.submitting') : t('resetPassword.submit')}
            </Button>
          </form>
        )}
      </Card>
    </div>
  )
}

export default ResetPassword
