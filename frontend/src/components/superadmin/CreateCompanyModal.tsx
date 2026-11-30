import { useState } from 'react'
import { toast } from 'sonner'

import { createSuperadminCompany } from '../../services/api'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Input } from '../ui/input'
import FormField from '../form/FormField'
import FormLabel from '../form/FormLabel'
import FormError from '../form/FormError'
import { Button } from '../ui/button'
import { useTranslation } from 'react-i18next'

interface CreateCompanyModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}

function CreateCompanyModal({ open, onOpenChange, onCreated }: CreateCompanyModalProps) {
  const { t } = useTranslation()

  const [companyName, setCompanyName] = useState('')
  const [adminEmail, setAdminEmail] = useState('')
  const [adminPassword, setAdminPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resetForm = () => {
    setCompanyName('')
    setAdminEmail('')
    setAdminPassword('')
    setError(null)
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setSubmitting(true)
    setError(null)

    try {
      await createSuperadminCompany({
        name: companyName,
        admin_email: adminEmail,
        admin_password: adminPassword,
      })
      toast.success(t('superadmin:createCompanyModal.companyCreated'))
      resetForm()
      onCreated()
      onOpenChange(false)
    } catch (err) {
      console.error('Create company failed', err)
      setError(t('superadmin:createCompanyModal.unableCreateCompany'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg p-0">
        <form className="flex min-h-0 max-h-[inherit] flex-col" onSubmit={handleSubmit}>
          <div className="shrink-0 space-y-1 border-b border-zinc-200 px-6 py-4">
            <DialogTitle>{t('superadmin:createCompany')}</DialogTitle>
            <DialogDescription>{t('superadmin:createCompanyModal.manageCompanyCreationSaasConfiguration')}</DialogDescription>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
            <div className="space-y-2">
              <FormLabel htmlFor="company-name">{t('superadmin:createCompanyModal.companyName')}</FormLabel>
              <FormField>
                <Input
                  id="company-name"
                  value={companyName}
                  onChange={(event) => setCompanyName(event.target.value)}
                  placeholder={t('superadmin:createCompanyModal.companyName')}
                  required
                />
              </FormField>
            </div>
            <div className="space-y-2">
              <FormLabel htmlFor="admin-email">{t('superadmin:createCompanyModal.adminEmail')}</FormLabel>
              <FormField>
                <Input
                  id="admin-email"
                  type="email"
                  value={adminEmail}
                  onChange={(event) => setAdminEmail(event.target.value)}
                  placeholder="admin@example.com"
                  required
                />
              </FormField>
            </div>
            <div className="space-y-2">
              <FormLabel htmlFor="admin-password">{t('superadmin:createCompanyModal.adminPassword')}</FormLabel>
              <FormField>
                <Input
                  id="admin-password"
                  type="password"
                  value={adminPassword}
                  onChange={(event) => setAdminPassword(event.target.value)}
                  placeholder="••••••••"
                  required
                  minLength={8}
                />
              </FormField>
            </div>
            {error ? <FormError>{error}</FormError> : null}
          </div>
          <div className="shrink-0 border-t border-zinc-200 px-6 py-4">
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" className="max-sm:h-11" onClick={() => onOpenChange(false)}>
                {t('common:actions.cancel')}
              </Button>
              <Button type="submit" className="max-sm:h-11" disabled={submitting}>
                {submitting ? t('superadmin:createCompanyModal.creating') : t('superadmin:createCompany')}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default CreateCompanyModal
