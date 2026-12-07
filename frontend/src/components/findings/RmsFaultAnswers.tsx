import { useTranslation } from 'react-i18next'

import { cn } from '../../lib/utils'
import { unitCtx } from '../../lib/units'
import { RMS_FAULT_ANSWERS, type RmsFaultAnswer } from '../../lib/findings'
import { SeverityBadge, StateBadge } from './FindingBadges'
import { useDaysText } from './useDaysText'
import type { Finding } from '../../services/api'

interface RmsFaultAnswersProps {
  /** Unique per elevator row (ids and test hooks) */
  idPrefix: string
  elevatorLabel: string
  unit?: { unit_type?: string | null } | null
  faults: Finding[]
  answers: Record<number, RmsFaultAnswer | undefined>
  onAnswer: (findingId: number, answer: RmsFaultAnswer) => void
  /** highlight faults without an answer (after a failed save) */
  showErrors: boolean
}

/**
 * Under an elevator in the RMS form: every fault that is open on it needs ONE answer (still the same / waiting for part /
 * in progress). An RMS cannot resolve a fault: that is done by an intervention (or an admin with a reason).
 */
function RmsFaultAnswers({ idPrefix, elevatorLabel, unit, faults, answers, onAnswer, showErrors }: RmsFaultAnswersProps) {
  const { t } = useTranslation('findings')
  const daysText = useDaysText()
  if (faults.length === 0) return null

  return (
    <div data-testid="rms-fault-answers" data-elevator={elevatorLabel} className="w-full basis-full space-y-2 rounded-lg border border-amber-200 bg-amber-50/60 p-3">
      <div>
        <p className="text-sm font-semibold text-zinc-900">{t('answers.title', { count: faults.length, context: unitCtx(unit) })}</p>
        <p className="text-xs text-zinc-500">{t('answers.hint')}</p>
      </div>
      <ul className="space-y-2">
        {faults.map((fault) => {
          const answer = answers[fault.id]
          const missing = showErrors && !answer
          return (
            <li
              key={fault.id}
              data-testid="open-fault"
              data-finding-id={fault.id}
              data-unanswered={missing ? 'true' : undefined}
              className={cn('space-y-1.5 rounded-md bg-white/80 p-2', missing ? 'border border-rose-400 ring-1 ring-rose-300' : '')}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <SeverityBadge severity={fault.severity} />
                <StateBadge state={fault.state} />
                <span className="text-xs text-zinc-500">{daysText(fault)}</span>
              </div>
              <p className="break-words text-sm text-zinc-800">{fault.description}</p>
              <div role="radiogroup" aria-label={fault.description} className="flex flex-wrap gap-2">
                {RMS_FAULT_ANSWERS.map((choice) => (
                  <label
                    key={choice}
                    className={cn(
                      'flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm',
                      answer === choice ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 bg-white text-zinc-700'
                    )}
                  >
                    <input
                      type="radio"
                      name={`${idPrefix}-${fault.id}`}
                      data-testid={`fault-answer-${choice}`}
                      checked={answer === choice}
                      onChange={() => onAnswer(fault.id, choice)}
                      className="h-4 w-4"
                    />
                    {t(`answers.${choice}`)}
                  </label>
                ))}
              </div>
              {missing ? (
                <p role="alert" data-testid="fault-answer-required" className="text-xs font-medium text-rose-600">
                  {t('answers.required')}
                </p>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export default RmsFaultAnswers
