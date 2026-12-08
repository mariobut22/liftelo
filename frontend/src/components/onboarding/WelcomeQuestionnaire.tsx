import { useState } from 'react'
import { ArrowLeft, Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { cn } from '../../lib/utils'

export interface SignupProfile {
  elevator_band?: string
  technician_band?: string
  current_tools?: string[]
  needs?: string[]
  source?: string
  source_other?: string
  phone?: string
  contact_consent?: boolean
}

type StepId = 'name' | 'elevators' | 'technicians' | 'tools' | 'needs' | 'source' | 'contact'

const ELEVATOR_BANDS = ['up_to_50', '51_200', '201_500', '500_plus']
const TECHNICIAN_BANDS = ['1_2', '3_5', '6_15', '16_plus']
const TOOLS = ['paper', 'excel', 'other_software', 'nothing']
const NEEDS = ['rms', 'interventions', 'faults', 'pdf_signature', 'client_portal', 'other']
const SOURCES = ['google', 'recommendation', 'social', 'other']

const REQUIRED: StepId[] = ['name', 'elevators', 'technicians']

interface Props {
  /** true = step 1 asks for the company name (workspace creation); false = company already exists */
  askName: boolean
  submitting: boolean
  onSubmit: (name: string, profile: SignupProfile) => void | Promise<void>
  /** shown on the last step as a way out for the "company already exists" variant */
  onSkipAll?: () => void
}

function OptionCard({ label, selected, multi, onClick }: { label: string; selected: boolean; multi?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      role={multi ? 'checkbox' : 'radio'}
      aria-checked={selected}
      className={cn(
        'flex min-h-14 w-full items-center justify-between gap-3 rounded-xl border-2 px-4 py-3 text-left text-base font-medium transition-colors',
        selected ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 bg-white text-zinc-900 hover:border-zinc-400'
      )}
    >
      <span>{label}</span>
      <span
        className={cn(
          'flex h-6 w-6 shrink-0 items-center justify-center border-2',
          multi ? 'rounded-md' : 'rounded-full',
          selected ? 'border-white bg-white text-zinc-900' : 'border-zinc-300'
        )}
        aria-hidden="true"
      >
        {selected ? <Check className="h-4 w-4" /> : null}
      </span>
    </button>
  )
}

function WelcomeQuestionnaire({ askName, submitting, onSubmit, onSkipAll }: Props) {
  const { t } = useTranslation()
  const steps: StepId[] = [...(askName ? (['name'] as StepId[]) : []), 'elevators', 'technicians', 'tools', 'needs', 'source', 'contact']
  const [index, setIndex] = useState(0)
  const [name, setName] = useState('')
  const [profile, setProfile] = useState<SignupProfile>({})

  const step = steps[index]
  const isLast = index === steps.length - 1
  const required = REQUIRED.includes(step)
  const valid =
    step === 'name' ? Boolean(name.trim()) : step === 'elevators' ? Boolean(profile.elevator_band) : step === 'technicians' ? Boolean(profile.technician_band) : true

  const toggle = (key: 'current_tools' | 'needs', value: string) =>
    setProfile((prev) => {
      const list = prev[key] ?? []
      return { ...prev, [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value] }
    })

  const finish = (withContact: boolean) => {
    const out: SignupProfile = { ...profile }
    if (!withContact) {
      delete out.phone
      delete out.contact_consent
    } else if (!out.phone?.trim()) {
      delete out.phone
    }
    if (out.source !== 'other') delete out.source_other
    void onSubmit(name.trim(), out)
  }

  const next = () => {
    if (!valid || submitting) return
    if (isLast) finish(true)
    else setIndex(index + 1)
  }
  const skip = () => {
    if (submitting) return
    if (step === 'tools') setProfile((p) => ({ ...p, current_tools: [] }))
    if (step === 'needs') setProfile((p) => ({ ...p, needs: [] }))
    if (step === 'source') setProfile((p) => ({ ...p, source: undefined, source_other: undefined }))
    if (isLast) finish(false)
    else setIndex(index + 1)
  }

  const title = t(`auth:welcomeSurvey.steps.${step}.title`)
  const hint = t(`auth:welcomeSurvey.steps.${step}.hint`)
  const percent = Math.round(((index + 1) / steps.length) * 100)

  return (
    <div className="flex min-h-[100dvh] flex-col bg-zinc-50">
      <header className="mx-auto w-full max-w-xl px-4 pt-5">
        <div className="mb-3 flex items-center justify-between">
          <span className="text-xl font-semibold tracking-tight text-zinc-900">Liftelo</span>
          <span className="text-sm text-zinc-500" data-testid="welcome-step-count">
            {t('auth:welcomeSurvey.stepOf', { current: index + 1, total: steps.length })}
          </span>
        </div>
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-zinc-200"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div className="h-full rounded-full bg-zinc-900 transition-all duration-300" style={{ width: `${percent}%` }} />
        </div>
      </header>

      <main className="mx-auto w-full max-w-xl flex-1 px-4 pb-6 pt-6">
        {index === 0 ? <p className="mb-1 text-sm font-medium text-zinc-500">{t('auth:welcomeSurvey.welcome')}</p> : null}
        <h1 className="text-2xl font-semibold leading-tight text-zinc-900">{title}</h1>
        <p className="mt-1 text-sm text-zinc-500">{hint}</p>

        <div className="mt-5 space-y-3" role={step === 'tools' || step === 'needs' ? 'group' : step === 'name' || step === 'contact' ? undefined : 'radiogroup'} aria-label={title}>
          {step === 'name' ? (
            <div className="space-y-2">
              <label className="text-sm font-medium text-zinc-700" htmlFor="workspace-name">
                {t('common:labels.companyName')}
              </label>
              <Input
                id="workspace-name"
                className="h-12 text-base"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('auth:onboarding.eGLifteloServisD')}
                autoFocus
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    next()
                  }
                }}
              />
            </div>
          ) : null}

          {step === 'elevators'
            ? ELEVATOR_BANDS.map((v) => (
                <OptionCard key={v} label={t(`auth:welcomeSurvey.options.elevators.${v}`)} selected={profile.elevator_band === v} onClick={() => setProfile((p) => ({ ...p, elevator_band: v }))} />
              ))
            : null}

          {step === 'technicians'
            ? TECHNICIAN_BANDS.map((v) => (
                <OptionCard key={v} label={t(`auth:welcomeSurvey.options.technicians.${v}`)} selected={profile.technician_band === v} onClick={() => setProfile((p) => ({ ...p, technician_band: v }))} />
              ))
            : null}

          {step === 'tools'
            ? TOOLS.map((v) => (
                <OptionCard key={v} multi label={t(`auth:welcomeSurvey.options.tools.${v}`)} selected={(profile.current_tools ?? []).includes(v)} onClick={() => toggle('current_tools', v)} />
              ))
            : null}

          {step === 'needs'
            ? NEEDS.map((v) => (
                <OptionCard key={v} multi label={t(`auth:welcomeSurvey.options.needs.${v}`)} selected={(profile.needs ?? []).includes(v)} onClick={() => toggle('needs', v)} />
              ))
            : null}

          {step === 'source' ? (
            <>
              {SOURCES.map((v) => (
                <OptionCard key={v} label={t(`auth:welcomeSurvey.options.source.${v}`)} selected={profile.source === v} onClick={() => setProfile((p) => ({ ...p, source: v }))} />
              ))}
              {profile.source === 'other' ? (
                <Input
                  className="h-12 text-base"
                  value={profile.source_other ?? ''}
                  maxLength={200}
                  onChange={(event) => setProfile((p) => ({ ...p, source_other: event.target.value }))}
                  placeholder={t('auth:welcomeSurvey.sourceOtherPlaceholder')}
                  aria-label={t('auth:welcomeSurvey.sourceOtherPlaceholder')}
                />
              ) : null}
            </>
          ) : null}

          {step === 'contact' ? (
            <div className="space-y-4">
              <div className="space-y-2">
                <label className="text-sm font-medium text-zinc-700" htmlFor="welcome-phone">
                  {t('auth:welcomeSurvey.phoneLabel')}
                </label>
                <Input
                  id="welcome-phone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  className="h-12 text-base"
                  value={profile.phone ?? ''}
                  maxLength={40}
                  onChange={(event) => setProfile((p) => ({ ...p, phone: event.target.value }))}
                  placeholder="+385 91 234 5678"
                />
              </div>
              <label className="flex min-h-14 cursor-pointer items-start gap-3 rounded-xl border-2 border-zinc-200 bg-white p-4 text-sm text-zinc-700">
                <input
                  type="checkbox"
                  className="mt-0.5 h-5 w-5 shrink-0 accent-zinc-900"
                  checked={Boolean(profile.contact_consent)}
                  onChange={(event) => setProfile((p) => ({ ...p, contact_consent: event.target.checked }))}
                />
                <span>{t('auth:welcomeSurvey.consentLabel')}</span>
              </label>
            </div>
          ) : null}
        </div>
      </main>

      <footer className="sticky bottom-0 border-t border-zinc-200 bg-white/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto flex w-full max-w-xl items-center gap-2">
          {index > 0 ? (
            <Button type="button" variant="outline" className="h-12 px-4" onClick={() => setIndex(index - 1)} disabled={submitting} aria-label={t('auth:welcomeSurvey.back')}>
              <ArrowLeft className="h-5 w-5" />
            </Button>
          ) : null}
          {!required ? (
            <Button type="button" variant="ghost" className="h-12 px-4" onClick={skip} disabled={submitting}>
              {t('auth:welcomeSurvey.skip')}
            </Button>
          ) : null}
          <Button type="button" className="h-12 flex-1 text-base" onClick={next} disabled={!valid || submitting}>
            {submitting ? t('auth:onboarding.creatingWorkspace') : isLast ? t(askName ? 'auth:onboarding.createWorkspace' : 'auth:welcomeSurvey.finish') : t('auth:welcomeSurvey.next')}
          </Button>
        </div>
        {onSkipAll && index === 0 ? (
          <div className="mx-auto mt-1 flex max-w-xl justify-center">
            <button type="button" className="py-2 text-sm text-zinc-500 underline" onClick={onSkipAll}>
              {t('auth:welcomeSurvey.skipAll')}
            </button>
          </div>
        ) : null}
      </footer>
    </div>
  )
}

export default WelcomeQuestionnaire
