import { useState } from 'react'
import { AlertTriangle, Search } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { ApiError, getUserPurgePreview, purgeUser } from '../../services/api'
import type { UserPurgePreview } from '../../types/superadmin'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import FormError from '../form/FormError'

const LABEL_CLASS = 'block text-sm font-medium text-zinc-700'

/** Superadmin home: delete an account that belongs to no company (e.g. removed from it, or signed up with Google and never finished onboarding). */
export default function PurgeUserCard() {
  const { t } = useTranslation('superadmin')
  const [email, setEmail] = useState('')
  const [preview, setPreview] = useState<UserPurgePreview | null>(null)
  const [checking, setChecking] = useState(false)
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  const phrase = preview?.confirm_phrase ?? ''
  const canSubmit = Boolean(preview?.can_purge) && reason.trim().length >= 5 && password.length > 0 && phrase !== '' && confirm.trim() === phrase && !submitting

  const reset = () => {
    setPreview(null)
    setReason('')
    setPassword('')
    setConfirm('')
    setError(null)
  }

  const check = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!emailValid || checking) return
    setChecking(true)
    reset()
    try {
      setPreview(await getUserPurgePreview(email.trim()))
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('purgeUser.checkFailed'))
    } finally {
      setChecking(false)
    }
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      await purgeUser({ email: email.trim(), reason: reason.trim(), password, confirm: confirm.trim() })
      toast.success(t('purgeUser.done'))
      setEmail('')
      reset()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('companyDetail.actionFailed'))
      if (err instanceof ApiError && (err.code === 'invalid_password' || err.code === 'too_many_attempts')) setPassword('')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="rounded-2xl border border-red-200 bg-white p-4 shadow-sm sm:p-6" data-testid="purge-user-card">
      <h2 className="text-lg font-semibold text-zinc-900">{t('purgeUser.title')}</h2>
      <p className="mt-1 text-sm text-zinc-600">{t('purgeUser.description')}</p>
      <form onSubmit={check} className="mt-4 flex flex-col gap-2 sm:flex-row">
        <div className="min-w-0 flex-1">
          <label htmlFor="sa-purge-user-email" className="sr-only">{t('purgeUser.emailLabel')}</label>
          <Input
            id="sa-purge-user-email"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(e) => { setEmail(e.target.value); if (preview) reset() }}
            placeholder={t('purgeUser.emailPlaceholder')}
          />
        </div>
        <Button type="submit" variant="outline" className="max-sm:h-11" disabled={!emailValid || checking}>
          <Search className="mr-2 h-4 w-4" aria-hidden="true" />
          {checking ? t('companyDetail.working') : t('purgeUser.check')}
        </Button>
      </form>

      {preview && !preview.found ? <p className="mt-3 text-sm text-zinc-600" data-testid="purge-user-notfound">{t('purgeUser.blocked.user_not_found')}</p> : null}
      {preview?.found ? (
        <div className="mt-4 space-y-4" data-testid="purge-user-preview">
          {preview.blocked_by ? (
            <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800" role="alert">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t(`purgeUser.blocked.${preview.blocked_by}`, { count: preview.memberships ?? 0 })}</span>
            </p>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <div className="rounded-lg border border-zinc-200 p-3 text-sm">
                <p className="font-medium text-zinc-900">{t('purgeUser.willDelete', { count: preview.rows_total ?? 0 })}</p>
                {preview.counts?.length ? (
                  <ul className="mt-1 columns-2 gap-4 text-xs text-zinc-600">
                    {preview.counts.map((row) => (
                      <li key={row.name} className="break-all">{row.name}: {row.count}</li>
                    ))}
                  </ul>
                ) : null}
                <p className="mt-2 text-xs text-zinc-500">{t('companyDetail.purge.reuseEmail')}</p>
              </div>
              <p className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800" role="alert">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t('companyDetail.purge.irreversible')}</span>
              </p>
              <div className="space-y-1.5">
                <label htmlFor="sa-purge-user-reason" className={LABEL_CLASS}>{t('companyDetail.fields.reason')}</label>
                <textarea
                  id="sa-purge-user-reason"
                  rows={2}
                  maxLength={500}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder={t('companyDetail.fields.reasonPlaceholder')}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 shadow-sm placeholder:text-zinc-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="sa-purge-user-password" className={LABEL_CLASS}>{t('companyDetail.fields.password')}</label>
                <Input id="sa-purge-user-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="sa-purge-user-confirm" className={LABEL_CLASS}>{t('companyDetail.purge.confirmLabel', { phrase })}</label>
                <Input id="sa-purge-user-confirm" autoComplete="off" autoCapitalize="characters" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={phrase} />
              </div>
              <Button type="submit" variant="destructive" className="w-full max-sm:h-11 sm:w-auto" disabled={!canSubmit}>
                {submitting ? t('companyDetail.working') : t('purgeUser.confirm')}
              </Button>
            </form>
          )}
        </div>
      ) : null}
      {error ? <div className="mt-3"><FormError>{error}</FormError></div> : null}
    </section>
  )
}
