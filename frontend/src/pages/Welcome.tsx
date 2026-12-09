import { useState } from 'react'
import { useNavigate } from 'react-router-dom'

import WelcomeQuestionnaire, { type SignupProfile } from '../components/onboarding/WelcomeQuestionnaire'
import { saveSignupProfile } from '../services/api'

// Shown once right after self-registration (the company already exists): same questionnaire without the name step.
function Welcome() {
  const navigate = useNavigate()
  const [submitting, setSubmitting] = useState(false)

  const done = () => navigate('/dashboard/home', { replace: true })

  const submit = async (_name: string, profile: SignupProfile) => {
    if (submitting) return
    setSubmitting(true)
    try {
      await saveSignupProfile(profile)
    } catch {
      // the answers are optional: never block the user from entering the app
    } finally {
      setSubmitting(false)
      done()
    }
  }

  return <WelcomeQuestionnaire askName={false} submitting={submitting} onSubmit={submit} onSkipAll={done} />
}

export default Welcome
