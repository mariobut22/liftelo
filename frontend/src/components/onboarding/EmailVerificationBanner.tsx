import { useState } from 'react'
import { MailWarning } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '../ui/button'
import { resendVerificationEmail } from '../../services/api'
import useAuthStore from '../../store/authStore'

/**
 * Banner for accounts whose e-mail address is not confirmed yet (only exists when the server runs with REQUIRE_EMAIL_VERIFICATION;
 * `user.email_unverified` comes from GET /api/login/check). The account keeps working; inviting users and paying are blocked
 * server side (403 email_not_verified) until the link is used. "Resend e-mail" is rate limited by the server (429).
 */
function EmailVerificationBanner() {
  const { t } = useTranslation('nav')
  const unverified = useAuthStore((state) => state.user?.email_unverified === true)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)

  if (!unverified) return null

  const resend = async () => {
    setSending(true)
    try {
      await resendVerificationEmail()
      setSent(true)
      toast.success(t('emailBanner.sent'))
    } catch (err) {
      // ApiError messages are already translated (429 too_many_attempts etc.)
      toast.error(err instanceof Error ? err.message : t('emailBanner.resend'))
    } finally {
      setSending(false)
    }
  }

  return (
    <div
      role="status"
      data-testid="email-verification-banner"
      className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
    >
      <span className="flex min-w-0 items-start gap-2">
        <MailWarning className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{t('emailBanner.text')}</span>
      </span>
      <Button size="sm" variant="outline" disabled={sending || sent} onClick={() => void resend()} className="border-current bg-white/70 text-current hover:bg-white">
        {sending ? t('emailBanner.sending') : sent ? t('emailBanner.sentShort') : t('emailBanner.resend')}
      </Button>
    </div>
  )
}

export default EmailVerificationBanner
