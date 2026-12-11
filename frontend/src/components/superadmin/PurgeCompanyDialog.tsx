import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { ApiError, getCompanyPurgePreview, purgeCompany } from '../../services/api'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Input } from '../ui/input'
import { Button } from '../ui/button'
import { Skeleton } from '../ui/skeleton'
import FormError from '../form/FormError'

const LABEL_CLASS = 'block text-sm font-medium text-zinc-700'

interface Props {
  company: { id: number; name: string }
  open: boolean
  onClose: () => void
  /** called after the company was deleted for good */
  onDeleted: () => void
}

export default function PurgeCompanyDialog({ company, open, onClose, onDeleted }: Props) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      {open ? <PurgeBody key={company.id} company={company} onClose={onClose} onDeleted={onDeleted} /> : null}
    </Dialog>
  )
}

function PurgeBody({ company, onClose, onDeleted }: Omit<Props, 'open'>) {
  const { t } = useTranslation('superadmin')
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const preview = useQuery({
    queryKey: ['superadmin', 'company-purge-preview', company.id],
    queryFn: () => getCompanyPurgePreview(company.id),
    retry: false,
    gcTime: 0,
  })
  const data = preview.data
  const phrase = data?.confirm_phrase ?? ''
  const canSubmit = Boolean(data?.can_purge) && reason.trim().length >= 5 && password.length > 0 && phrase !== '' && confirm.trim() === phrase && !submitting
  const megabytes = data ? (data.file_bytes / 1024 / 1024).toFixed(1) : '0'

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      await purgeCompany(company.id, { reason: reason.trim(), password, confirm: confirm.trim() })
      toast.success(t('companyDetail.purge.done'))
      onDeleted()
    } catch (err) {
      setError(err instanceof ApiError ? (err.code === 'subscription_active' ? t('companyDetail.purge.subscriptionActive') : err.message) : t('companyDetail.actionFailed'))
      if (err instanceof ApiError && (err.code === 'invalid_password' || err.code === 'too_many_attempts')) setPassword('')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <DialogContent className="max-w-lg">
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="superadmin-dialog-scroll">
        <div className="space-y-2 border-b border-zinc-200 px-6 py-4">
          <DialogTitle className="text-red-700">{t('companyDetail.purge.title', { company: company.name })}</DialogTitle>
          <DialogDescription>{t('companyDetail.purge.description')}</DialogDescription>
        </div>
        <form onSubmit={handleSubmit}>
          <div className="space-y-4 px-6 py-4">
            <p className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800" role="alert">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t('companyDetail.purge.irreversible')}</span>
            </p>

            <div className="rounded-lg border border-zinc-200 p-3 text-sm" data-testid="purge-preview">
              <p className="mb-2 font-medium text-zinc-900">{t('companyDetail.purge.willDelete')}</p>
              {preview.isLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-4 w-1/2" />
                </div>
              ) : preview.isError || !data ? (
                <FormError>{t('companyDetail.purge.previewFailed')}</FormError>
              ) : (
                <>
                  <ul className="space-y-1 text-zinc-700">
                    <li>{t('companyDetail.purge.rows', { count: data.rows_total })}</li>
                    <li>{t('companyDetail.purge.usersDeleted', { count: data.users_deleted })}</li>
                    {data.users_kept > 0 ? <li>{t('companyDetail.purge.usersKept', { count: data.users_kept })}</li> : null}
                    <li>{t('companyDetail.purge.files', { count: data.files, size: megabytes })}</li>
                  </ul>
                  {data.counts.length ? (
                    <details className="mt-2 text-xs text-zinc-500">
                      <summary className="min-h-8 cursor-pointer py-1">{t('companyDetail.purge.details')}</summary>
                      <ul className="mt-1 columns-2 gap-4">
                        {data.counts.map((row) => (
                          <li key={row.name} className="break-all">{row.name}: {row.count}</li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                  <p className="mt-2 text-xs text-zinc-500">{t('companyDetail.purge.reuseEmail')}</p>
                  {data.blockers.subscription_active ? <FormError>{t('companyDetail.purge.subscriptionActive')}</FormError> : null}
                  {data.blockers.unknown_tables.length ? (
                    <FormError>{t('companyDetail.purge.unknownTables', { tables: data.blockers.unknown_tables.map((x) => x.name).join(', ') })}</FormError>
                  ) : null}
                </>
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="sa-purge-reason" className={LABEL_CLASS}>{t('companyDetail.fields.reason')}</label>
              <textarea
                id="sa-purge-reason"
                rows={2}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('companyDetail.fields.reasonPlaceholder')}
                className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 shadow-sm placeholder:text-zinc-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
              />
              <p className={`text-xs ${reason.trim().length >= 5 ? 'text-zinc-500' : 'text-amber-700'}`}>{t('companyDetail.fields.reasonHint', { count: reason.trim().length })}</p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sa-purge-password" className={LABEL_CLASS}>{t('companyDetail.fields.password')}</label>
              <Input id="sa-purge-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
              <p className="text-xs text-zinc-500">{t('companyDetail.fields.passwordHint')}</p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="sa-purge-confirm" className={LABEL_CLASS}>{t('companyDetail.purge.confirmLabel', { phrase })}</label>
              <Input id="sa-purge-confirm" autoComplete="off" autoCapitalize="characters" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={phrase} />
            </div>
            {error ? <FormError>{error}</FormError> : null}
          </div>
          <div className="flex flex-row-reverse gap-2 border-t border-zinc-200 px-6 py-4">
            <Button type="button" variant="outline" className="max-sm:h-11 flex-1 sm:flex-none" onClick={onClose}>
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" variant="destructive" className="max-sm:h-11 flex-1 sm:flex-none" disabled={!canSubmit}>
              {submitting ? t('companyDetail.working') : t('companyDetail.purge.confirm')}
            </Button>
          </div>
        </form>
      </div>
    </DialogContent>
  )
}
