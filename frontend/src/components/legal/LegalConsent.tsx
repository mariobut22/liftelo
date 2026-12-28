import { useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { legalUrl } from '../../config/legal'

type LegalConsentProps = {
  id?: string
  checked: boolean
  onChange: (checked: boolean) => void
}

const linkClass = 'font-medium text-slate-900 underline underline-offset-2'

/**
 * Two explicit checkboxes: (1) Terms of Service + Privacy Policy (links to the public legal pages), (2) the BETA notice.
 * `onChange(true)` fires only while BOTH are ticked, so callers keep a single boolean.
 */
function LegalConsent({ id = 'accept_terms', checked, onChange }: LegalConsentProps) {
  const { i18n } = useTranslation()
  const [terms, setTerms] = useState(checked)
  const [beta, setBeta] = useState(checked)

  const update = (nextTerms: boolean, nextBeta: boolean) => {
    setTerms(nextTerms)
    setBeta(nextBeta)
    onChange(nextTerms && nextBeta)
  }

  return (
    <div className="space-y-3 text-sm text-slate-600">
      <div className="flex items-start gap-3">
        <input
          id={id}
          name={id}
          type="checkbox"
          checked={terms}
          onChange={(event) => update(event.target.checked, beta)}
          className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300"
          required
        />
        <label htmlFor={id}>
          <Trans
            i18nKey="auth:legal.acceptTermsAndPrivacy"
            components={{
              terms: <a href={legalUrl('terms', i18n.language)} target="_blank" rel="noopener noreferrer" className={linkClass} />,
              privacy: <a href={legalUrl('privacy', i18n.language)} target="_blank" rel="noopener noreferrer" className={linkClass} />,
            }}
          />
        </label>
      </div>
      <div className="flex items-start gap-3">
        <input
          id={`${id}-beta`}
          name={`${id}-beta`}
          type="checkbox"
          checked={beta}
          onChange={(event) => update(terms, event.target.checked)}
          className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300"
          required
        />
        <label htmlFor={`${id}-beta`}>
          <Trans i18nKey="auth:legal.acceptBeta" components={{ strong: <strong className="font-semibold text-slate-900" /> }} />
        </label>
      </div>
    </div>
  )
}

export default LegalConsent
