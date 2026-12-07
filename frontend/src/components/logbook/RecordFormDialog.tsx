import { useEffect, useMemo, useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Input } from '../ui/input'
import { useInvalidateElevatorRecords } from '../../hooks/queries/useElevatorLogbook'
import { ANNUAL_MONTHS, INSPECTION_TYPES, RECORD_TYPES } from '../../lib/elevatorRecords'
import { addMonthsYmd, formatYmd, parseYmd, todayYmd } from '../../lib/warranties'
import { cn } from '../../lib/utils'
import { unitCtx } from '../../lib/units'
import { createElevatorRecord, type ElevatorRecordType, type InspectionResult } from '../../services/api'

type FormValues = {
  record_type: ElevatorRecordType
  title: string
  identifier: string
  performed_on: string
  valid_until: string
  performed_by: string
  document_ref: string
  result: '' | InspectionResult
  notes: string
}

const labelClass = 'text-xs font-semibold text-zinc-500'
const fieldClass = 'mt-1 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700'
const errorClass = 'mt-1 text-xs text-rose-600'
const RESULTS: InspectionResult[] = ['passed', 'passed_with_remarks', 'failed']

const emptyValues = (type: ElevatorRecordType): FormValues => ({
  record_type: type,
  title: '',
  identifier: '',
  performed_on: todayYmd(),
  valid_until: '',
  performed_by: '',
  document_ref: '',
  result: '',
  notes: '',
})

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  elevatorId: number
  locationId: number
  /** Types the user may add (technicians: replaced parts only). */
  allowedTypes: ElevatorRecordType[]
  /** Type preselected when the dialog opens (usually the type of the tab the user is on). */
  presetType?: ElevatorRecordType
  /** the elevator / escalator the record is added to (adapts the wording for escalators) */
  unit?: { unit_type?: string | null } | null
}

/**
 * Dialog "Add record" of the service logbook: a type chooser (annual inspection, extraordinary inspection, fire extinguisher, replaced
 * part, other) and the fields of that type. The annual inspection's expiry is NOT typed: the form previews it (12 months, month-end
 * safe) and the server stores it. One scroll area for header + fields + buttons (usable with the on-screen keyboard).
 */
function RecordFormDialog({ open, onOpenChange, elevatorId, locationId, allowedTypes, presetType, unit }: Props) {
  const { t, i18n } = useTranslation('logbook')
  const { t: tc } = useTranslation()
  const invalidate = useInvalidateElevatorRecords()
  const [pending, setPending] = useState(false)
  const types = useMemo(() => RECORD_TYPES.filter((type) => allowedTypes.includes(type)), [allowedTypes])
  const initialType = presetType && types.includes(presetType) ? presetType : (types[0] ?? 'replaced_part')
  const { register, handleSubmit, reset, watch, setValue, formState } = useForm<FormValues>({ defaultValues: emptyValues(initialType) })
  const { errors } = formState

  useEffect(() => {
    if (open) reset(emptyValues(initialType))
  }, [open, initialType, reset])

  const type = watch('record_type')
  const performedOn = watch('performed_on')
  const annualUntil = type === 'annual_inspection' && parseYmd(performedOn) ? addMonthsYmd(performedOn, ANNUAL_MONTHS) : null
  const isInspection = INSPECTION_TYPES.includes(type)
  const needsTitle = type === 'fire_extinguisher' || type === 'replaced_part' || type === 'other'
  const showIdentifier = type === 'fire_extinguisher' || type === 'replaced_part' || type === 'other'
  const showValidUntil = type === 'fire_extinguisher' || type === 'other' || type === 'extraordinary_inspection'
  const validUntilRequired = type === 'fire_extinguisher'
  const titleKey = type === 'fire_extinguisher' ? 'titleExtinguisher' : type === 'replaced_part' ? 'titlePart' : 'titleOther'
  const placeholderKey = type === 'fire_extinguisher' ? 'titlePlaceholderExtinguisher' : type === 'replaced_part' ? 'titlePlaceholderPart' : 'titlePlaceholderOther'
  const dateKey = isInspection ? 'performedOnInspection' : type === 'fire_extinguisher' ? 'performedOnExtinguisher' : type === 'replaced_part' ? 'performedOnPart' : 'performedOnOther'
  const byKey = isInspection ? 'performedByInspection' : type === 'fire_extinguisher' ? 'performedByExtinguisher' : type === 'replaced_part' ? 'performedByPart' : 'performedByOther'

  const onSubmit = handleSubmit(async (values) => {
    setPending(true)
    try {
      await createElevatorRecord({
        elevator_id: elevatorId,
        location_id: locationId,
        record_type: values.record_type,
        title: needsTitle ? values.title.trim() || null : null,
        identifier: showIdentifier ? values.identifier.trim() || null : null,
        performed_on: values.performed_on,
        valid_until: showValidUntil && values.valid_until ? values.valid_until : null,
        performed_by: values.performed_by.trim() || null,
        document_ref: values.document_ref.trim() || null,
        result: isInspection && values.result ? values.result : null,
        notes: values.notes.trim() || null,
      })
      await invalidate()
      toast.success(t('form.saved'))
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('form.saveFailed'))
    } finally {
      setPending(false)
    }
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" data-testid="record-dialog">
        {/* one scroll area for header + fields + footer (keeps the dialog usable with the on-screen keyboard); the close X stays pinned */}
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="record-dialog-scroll">
          <div className="space-y-2 border-b border-zinc-200 px-6 py-4 pr-14">
            <DialogTitle>{t('form.addTitle')}</DialogTitle>
            <DialogDescription>{t('form.description')}</DialogDescription>
          </div>
          <form onSubmit={onSubmit} noValidate>
            <div className="space-y-4 px-6 py-4">
              <fieldset>
                <legend className={labelClass}>{t('form.type')}</legend>
                <div className="mt-1 grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t('form.type')}>
                  {types.map((value) => (
                    <label
                      key={value}
                      data-testid={`record-type-${value}`}
                      className={cn(
                        'flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm',
                        type === value ? 'border-zinc-900 bg-zinc-100 font-semibold text-zinc-900' : 'border-zinc-200 bg-white text-zinc-700'
                      )}
                    >
                      <input
                        type="radio"
                        className="h-4 w-4"
                        value={value}
                        checked={type === value}
                        onChange={() => setValue('record_type', value, { shouldValidate: false })}
                      />
                      {t(`types.${value}`)}
                    </label>
                  ))}
                </div>
                <p className="mt-1.5 text-xs text-zinc-500" data-testid="record-type-hint">
                  {types.length === 1 ? t('form.technicianOnly') : t(`typeHints.${type}`, { context: unitCtx(unit) })}
                </p>
              </fieldset>

              {needsTitle ? (
                <div>
                  <label className={labelClass} htmlFor="record-title">{t(`form.${titleKey}`)}</label>
                  <Input
                    id="record-title"
                    data-testid="record-title"
                    maxLength={150}
                    placeholder={t(`form.${placeholderKey}`)}
                    {...register('title', { validate: (value) => !needsTitle || value.trim().length > 0 || t('form.errors.title') })}
                  />
                  {errors.title ? <p className={errorClass}>{errors.title.message}</p> : null}
                </div>
              ) : null}
              {showIdentifier ? (
                <div>
                  <label className={labelClass} htmlFor="record-identifier">{t('form.identifier')}</label>
                  <Input id="record-identifier" data-testid="record-identifier" maxLength={100} placeholder={t('form.identifierPlaceholder')} {...register('identifier')} />
                </div>
              ) : null}

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className={labelClass} htmlFor="record-performed">{t(`form.${dateKey}`)}</label>
                  <Input
                    id="record-performed"
                    data-testid="record-performed"
                    type="date"
                    max={todayYmd()}
                    {...register('performed_on', { validate: (value) => (Boolean(parseYmd(value)) && value <= todayYmd()) || t('form.errors.date') })}
                  />
                  {errors.performed_on ? <p className={errorClass}>{errors.performed_on.message}</p> : null}
                </div>
                {showValidUntil ? (
                  <div>
                    <label className={labelClass} htmlFor="record-valid-until">{t(validUntilRequired ? 'form.validUntil' : 'form.validUntilOptional')}</label>
                    <Input
                      id="record-valid-until"
                      data-testid="record-valid-until"
                      type="date"
                      {...register('valid_until', {
                        validate: (value) => {
                          if (!value) return !validUntilRequired || t('form.errors.validUntil')
                          if (!parseYmd(value)) return t('form.errors.validUntil')
                          return !parseYmd(watch('performed_on')) || value >= watch('performed_on') || t('form.errors.validUntilOrder')
                        },
                      })}
                    />
                    {errors.valid_until ? <p className={errorClass}>{errors.valid_until.message}</p> : null}
                  </div>
                ) : null}
              </div>

              {type === 'annual_inspection' ? (
                <p
                  data-testid="record-preview"
                  data-valid-until={annualUntil ?? ''}
                  className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700"
                >
                  {annualUntil ? t('form.previewAnnual', { date: formatYmd(annualUntil, i18n.language) }) : t('form.previewEmpty')}
                </p>
              ) : null}

              {isInspection ? (
                <div>
                  <label className={labelClass} htmlFor="record-result">{t('form.result')}</label>
                  <select id="record-result" data-testid="record-result" className={fieldClass} {...register('result')}>
                    <option value="">{t('form.resultNone')}</option>
                    {RESULTS.map((value) => (
                      <option key={value} value={value}>{t(`result.${value}`)}</option>
                    ))}
                  </select>
                </div>
              ) : null}

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className={labelClass} htmlFor="record-by">{t(`form.${byKey}`)}</label>
                  <Input id="record-by" data-testid="record-by" maxLength={150} {...register('performed_by')} />
                </div>
                <div>
                  <label className={labelClass} htmlFor="record-document">{t('form.documentRef')}</label>
                  <Input id="record-document" data-testid="record-document" maxLength={100} {...register('document_ref')} />
                </div>
              </div>
              <div>
                <label className={labelClass} htmlFor="record-notes">{t('form.notes')}</label>
                <textarea id="record-notes" data-testid="record-notes" className={fieldClass} rows={3} maxLength={2000} {...register('notes')} />
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-zinc-200 px-6 py-3">
              <Button type="button" variant="secondary" className="min-h-11" onClick={() => onOpenChange(false)}>
                {tc('common:actions.cancel')}
              </Button>
              <Button type="submit" className="min-h-11" disabled={pending} data-testid="record-save">
                {pending ? tc('common:states.saving') : t('form.save')}
              </Button>
            </div>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default RecordFormDialog
