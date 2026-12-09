import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'

import WelcomeQuestionnaire, { type SignupProfile } from '../components/onboarding/WelcomeQuestionnaire'
import { createCompany } from '../services/api'
import { readReturnTo } from '../lib/returnTo'
import useAuthStore from '../store/authStore'
import { useTranslation } from 'react-i18next'

function Onboarding() {
  const { t } = useTranslation()

  const navigate = useNavigate()
  const location = useLocation()
  const [submitting, setSubmitting] = useState(false)
  const fetchSession = useAuthStore((state) => state.fetchSession)
  const fetchCompanies = useAuthStore((state) => state.fetchCompanies)

  const submit = async (name: string, profile: SignupProfile) => {
    if (!name || submitting) return
    setSubmitting(true)
    try {
      await createCompany({ name, profile })
      await Promise.all([fetchSession(), fetchCompanies()])
      toast.success(t('auth:onboarding.workspaceCreated'))
      navigate(readReturnTo(location.state) ?? '/dashboard/home', { replace: true })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('auth:onboarding.failedCreateWorkspace'))
    } finally {
      setSubmitting(false)
    }
  }

  return <WelcomeQuestionnaire askName submitting={submitting} onSubmit={submit} />
}

export default Onboarding
