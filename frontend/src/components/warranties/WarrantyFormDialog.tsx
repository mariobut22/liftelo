import { useEffect, useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Input } from '../ui/input'
import { useInvalidateWarranties } from '../../hooks/queries/useWarranties'
import { MAX_MONTHS, MIN_MONTHS, addMonthsYmd, formatYmd, parseYmd, todayYmd, toMonths } from '../../lib/warranties'
import { unitOptionLabel } from '../../lib/units'
import { createWarranty, updateWarranty, type Warranty } from '../../services/api'

type FormValues = {
  elevator_id: string
  title: string
  installed_on: string
  duration: string
  unit: 'months' | 'years'
  supplier: string
  document_ref: string
  notes: string
}

const labelClass = 'text-xs font-semibold text-zinc-500'
const fieldClass = 'mt-1 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700'
const errorClass = 'mt-1 text-xs text-rose-600'

const emptyValues = (elevatorId: number | null): FormValues => ({
  elevator_id: elevatorId ? String(elevatorId) : '',
  title: '',
  installed_on: todayYmd(),
  duration: '24',
  unit: 'months',
  supplier: '',
  document_ref: '',
  notes: '',
})

const valuesFromWarranty = (warranty: Warranty): FormValues => {
  const years = warranty.duration_months % 12 === 0
  return {
    elevator_id: String(warranty.elevator_id),
    title: warranty.title,
    installed_on: warranty.installed_on,
    duration: String(years ? warranty.duration_months / 12 : warranty.duration_months),
    unit: years ? 'years' : 'months',
    supplier: warranty.supplier ?? '',
    document_ref: warranty.document_ref ?? '',
    notes: warranty.notes ?? '',
  }
}

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  locationId: number
  elevators: Array<{ id: number; label: string; unit_type?: string | null }>
  /** Edit mode when set. */
  warranty?: Warranty | null
  /** Elevator preselected in add mode. */
  presetElevatorId?: number | null
}

/** Admin dialog: add / edit a warranty of one elevator of the location, with a live preview of the computed end date. */
function WarrantyFormDialog({ open, onOpenChange, locationId, elevators, warranty = null, presetElevatorId = null }: Props) {
  const { t, i18n } = useTranslation('warranties')
  const { t: tc } = useTranslation()
  const invalidate = useInvalidateWarranties()
  const [pending, setPending] = useState(false)
  const form = useForm<FormValues>({ defaultValues: emptyValues(presetElevatorId) })
  const { register, handleSubmit, reset, watch, formState } = form
  const { errors } = formState

  useEffect(() => {
    if (open) reset(warranty ? valuesFromWarranty(warranty) : emptyValues(presetElevatorId ?? (elevators.length === 1 ? elevators[0].id : null)))
  }, [open, warranty, presetElevatorId, elevators, reset])

  const installedOn = watch('installed_on')
  const duration = watch('duration')
  const unit = watch('unit')
  const amount = Number(duration)
  const months = Number.isInteger(amount) && amount > 0 ? toMonths(amount, unit) : NaN
  const validMonths = Number.isInteger(months) && months >= MIN_MONTHS && months <= MAX_MONTHS
  const endDate = parseYmd(installedOn) && validMonths ? addMonthsYmd(installedOn, months) : null
  const startsInFuture = Boolean(endDate) && installedOn > todayYmd()

  const onSubmit = handleSubmit(async (values) => {
    setPending(true)
    try {
      const payload = {
        location_id: locationId,
        elevator_id: Number(values.elevator_id),
        title: values.title.trim(),
        installed_on: values.installed_on,
        duration_months: toMonths(Number(values.duration), values.unit),
        supplier: values.supplier.trim() || null,
        document_ref: values.document_ref.trim() || null,
        notes: values.notes.trim() || null,
      }
      if (warranty) await updateWarranty(warranty.id, payload)
      else await createWarranty(payload)
      await invalidate()
      toast.success(t(warranty ? 'form.updated' : 'form.saved'))
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('form.saveFailed'))
    } finally {
      setPending(false)
    }
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl p-0" data-testid="warranty-dialog">
        <form onSubmit={onSubmit} noValidate className="flex max-h-[90vh] flex-col">
          <div className="shrink-0 border-b border-zinc-200 px-6 py-4">
            <DialogTitle>{t(warranty ? 'form.editTitle' : 'form.addTitle')}</DialogTitle>
            <DialogDescription>{t('form.description')}</DialogDescription>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
            <div>
              <label className={labelClass} htmlFor="warranty-elevator">{t('form.elevator')}</label>
              <select
                id="warranty-elevator"
                data-testid="warranty-elevator"
                className={fieldClass}
                {...register('elevator_id', { required: t('form.errors.elevator') })}
              >
                <option value="">{t('form.elevatorPlaceholder')}</option>
                {elevators.map((elevator) => (
                  <option key={elevator.id} value={elevator.id}>
                    {unitOptionLabel(tc, elevator)}
                  </option>
                ))}
              </select>
              {errors.elevator_id ? <p className={errorClass}>{errors.elevator_id.message}</p> : null}
            </div>
            <div>
              <label className={labelClass} htmlFor="warranty-title">{t('form.what')}</label>
              <Input
                id="warranty-title"
                data-testid="warranty-title"
                maxLength={150}
                placeholder={t('form.whatPlaceholder')}
                {...register('title', { validate: (value) => value.trim().length > 0 || t('form.errors.title') })}
              />
              {errors.title ? <p className={errorClass}>{errors.title.message}</p> : null}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass} htmlFor="warranty-installed">{t('form.installedOn')}</label>
                <Input
                  id="warranty-installed"
                  data-testid="warranty-installed"
                  type="date"
                  {...register('installed_on', { validate: (value) => Boolean(parseYmd(value)) || t('form.errors.date') })}
                />
                {errors.installed_on ? <p className={errorClass}>{errors.installed_on.message}</p> : null}
              </div>
              <div>
                <label className={labelClass} htmlFor="warranty-duration">{t('form.duration')}</label>
                <div className="flex gap-2">
                  <Input
                    id="warranty-duration"
                    data-testid="warranty-duration"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={unit === 'years' ? 20 : MAX_MONTHS}
                    className="min-w-0 flex-1"
                    {...register('duration', {
                      validate: (value) => {
                        const n = Number(value)
                        return (Number.isInteger(n) && toMonths(n, watch('unit')) >= MIN_MONTHS && toMonths(n, watch('unit')) <= MAX_MONTHS) || t('form.errors.duration')
                      },
                    })}
                  />
                  <select aria-label={t('form.unit')} data-testid="warranty-unit" className="w-32 shrink-0 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700" {...register('unit')}>
                    <option value="months">{t('form.unitMonths')}</option>
                    <option value="years">{t('form.unitYears')}</option>
                  </select>
                </div>
                {errors.duration ? <p className={errorClass}>{errors.duration.message}</p> : null}
              </div>
            </div>
            <p
              data-testid="warranty-preview"
              data-end={endDate ?? ''}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700"
            >
              {endDate
                ? startsInFuture
                  ? t('form.previewStarts', { start: formatYmd(installedOn, i18n.language), end: formatYmd(endDate, i18n.language) })
                  : t('form.previewEnds', { date: formatYmd(endDate, i18n.language) })
                : t('form.previewEmpty')}
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass} htmlFor="warranty-supplier">{t('form.supplier')}</label>
                <Input id="warranty-supplier" maxLength={150} {...register('supplier')} />
              </div>
              <div>
                <label className={labelClass} htmlFor="warranty-document">{t('form.documentRef')}</label>
                <Input id="warranty-document" maxLength={100} {...register('document_ref')} />
              </div>
            </div>
            <div>
              <label className={labelClass} htmlFor="warranty-notes">{t('form.notes')}</label>
              <textarea id="warranty-notes" className={fieldClass} rows={3} maxLength={2000} {...register('notes')} />
            </div>
          </div>
          <div className="flex shrink-0 justify-end gap-2 border-t border-zinc-200 px-6 py-4">
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              {tc('common:actions.cancel')}
            </Button>
            <Button type="submit" disabled={pending} data-testid="warranty-save">
              {pending ? tc('common:states.saving') : tc('common:actions.save')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default WarrantyFormDialog
