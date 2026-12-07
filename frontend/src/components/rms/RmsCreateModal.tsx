import { useEffect, useMemo, useRef, useState } from 'react'
import { useFieldArray, useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import OfflineNotice from '../offline/OfflineNotice'
import FormSection from '../form/FormSection'
import FormGrid from '../form/FormGrid'
import FormLabel from '../form/FormLabel'
import FormError from '../form/FormError'
import FormActions from '../form/FormActions'
import useLocations from '../../hooks/queries/useLocations'
import useLocationElevators from '../../hooks/queries/useLocationElevators'
import { setCtx, unitCtx } from '../../lib/units'
import { UnitTypeBadge } from '../units/UnitTypeBadge'
import useUsers from '../../hooks/queries/useUsers'
import useAuthStore from '../../store/authStore'
import { useCreateRms } from '../../hooks/mutations/useCreateRms'
import SignaturePad, { type SignaturePadHandle } from '../SignaturePad'
import ClientSignatureBlock, { type ClientSignatureBlockHandle } from '../signature/ClientSignatureBlock'
import i18n, { getLocale } from '../../i18n'
import { evaluateClientSignature } from '../../lib/reportSignatures'
import { getRmsPrefill, signReport, type CreateRmsPayload } from '../../services/api'
import { canQueueOffline, enqueueItem, isNetworkFailure, isOffline, newRecordId, signatureBlob } from '../../lib/offline/enqueue'
import { RMS_STATUS } from '../../lib/rmsStatus'
import FindingFields from '../findings/FindingFields'
import OpenFaultsNotice from '../findings/OpenFaultsNotice'
import WarrantyNotice from '../warranties/WarrantyNotice'
import { useActiveWarrantiesForLocation } from '../../hooks/queries/useWarranties'
import { useOpenFindingsForLocation } from '../../hooks/queries/useFindings'
import { buildFindingEntries, emptyFindingDraft, isRepairStatus, missingFindingDescriptions, useFindingsRole, type FindingDraft } from '../../lib/findings'

const statusOptions = [
  { value: RMS_STATUS.ok, labelKey: 'create.statusOptions.ok' },
  {
    value: RMS_STATUS.repairInService,
    labelKey: 'create.statusOptions.repairInService',
  },
  {
    value: RMS_STATUS.repairOutOfService,
    labelKey: 'create.statusOptions.repairOutOfService',
  },
] as const

const componentChecks = [
  { key: 'locks', labelKey: 'create.componentChecks.locks' },
  { key: 'governors', labelKey: 'create.componentChecks.governors' },
  { key: 'motor', labelKey: 'create.componentChecks.motor' },
  { key: 'machineRoom', labelKey: 'create.componentChecks.machineRoom' },
  { key: 'lighting', labelKey: 'create.componentChecks.lighting' },
  { key: 'cabinDoors', labelKey: 'create.componentChecks.cabinDoors' },
] as const

type RmsFormValues = {
  technician: string
  secondTechnician: string
  address: string
  rms_period: string
  notes: string
  status: string
  date: string
  items: Array<
    {
      elevator_label: string
      /** stable internal elevator id (history is linked to it; the label is only a snapshot) */
      elevator_id?: number
      status: string
      comment: string
    } & FindingDraft
  >
}

interface RmsCreateModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Optional: preselect this location when the dialog opens (used by the QR landing page). */
  presetLocationId?: number | null
  /** Optional: with presetLocationId, start with only this elevator in the list (QR scan); the rest can be added. */
  presetElevatorId?: number | null
}

const buildRmsMonth = (value: string) => {
  // Manual "RMS period" MM/YY (MM/YYYY also accepted) -> first day of that month
  const match = value.trim().match(/^(\d{1,2})\/(\d{2}|\d{4})$/)
  if (!match) return undefined
  const month = Number(match[1])
  if (month < 1 || month > 12) return undefined
  const year = match[2].length === 2 ? `20${match[2]}` : match[2]
  return `${year}-${String(month).padStart(2, '0')}-01`
}

const getToday = () => new Date().toISOString().slice(0, 10)

function RmsCreateModal({ open, onOpenChange, presetLocationId, presetElevatorId }: RmsCreateModalProps) {
  const { t } = useTranslation('rms')
  const { t: tFindings } = useTranslation('findings')
  const { data: locations } = useLocations()
  const { data: users } = useUsers()
  const authUser = useAuthStore((state) => state.user)
  const createRms = useCreateRms()
  const [locationSearch, setLocationSearch] = useState('')
  const [selectedLocationId, setSelectedLocationId] = useState<number | null>(null)
  const [isSigned, setIsSigned] = useState(false)
  const [isSigning, setIsSigning] = useState(false)
  // set when the user tried to save with a repair status but no description of the fault
  const [showFindingErrors, setShowFindingErrors] = useState(false)
  // already open faults answered "fixed in this visit" (default = still present, nothing is sent)
  const [fixedFindingIds, setFixedFindingIds] = useState<number[]>([])
  const [prefillLoading, setPrefillLoading] = useState(false)
  const techSignatureRef = useRef<SignaturePadHandle | null>(null)
  const clientBlockRef = useRef<ClientSignatureBlockHandle | null>(null)
  // one id per record: every retry (also after a lost connection) re-sends it, so the server never stores the visit twice
  const requestIdRef = useRef<string>(newRecordId())

  const {
    register,
    handleSubmit,
    control,
    reset,
    setValue,
    watch,
    setError,
    formState: { errors },
  } = useForm<RmsFormValues>({
    defaultValues: {
      technician: '',
      secondTechnician: '',
      address: '',
      rms_period: '',
      notes: '',
      status: 'O.K.',
      date: getToday(),
      items: [],
    },
  })

  const { data: elevators, isLoading: elevatorsLoading } = useLocationElevators(selectedLocationId ?? undefined)
  // open faults of the chosen location; offline / failed = no notice (never blocks the form)
  const { data: openFaultsData } = useOpenFindingsForLocation(selectedLocationId)
  const { data: activeWarrantyData } = useActiveWarrantiesForLocation(selectedLocationId)
  const unitsCtx = setCtx(elevators) // 'mixed' once the location has an escalator (generic "units" wording)
  const unitOf = (id?: number) => (id ? elevators?.find((elevator) => elevator.id === id) : undefined)
  const warrantiesFor = (label: string) => (activeWarrantyData?.items ?? []).filter((warranty) => warranty.elevator_label === label)
  const findingsRole = useFindingsRole()
  const openFaultsFor = (label: string) => (openFaultsData?.items ?? []).filter((fault) => fault.elevator_label === label)
  const { fields, replace, append } = useFieldArray({ control, name: 'items' })
  const watchedItems = watch('items')
  // Exact-elevator preselection (QR scan): only that elevator, until the user adds the others
  const [showAllElevators, setShowAllElevators] = useState(false)
  const showAllRef = useRef(false)
  const onlyElevatorId =
    presetElevatorId && presetLocationId && selectedLocationId === presetLocationId && !showAllElevators ? presetElevatorId : null
  const presetFound = Boolean(onlyElevatorId && elevators?.some((elevator) => elevator.id === onlyElevatorId))
  const hiddenElevators = presetFound ? (elevators ?? []).filter((elevator) => elevator.id !== onlyElevatorId) : []

  useEffect(() => {
    if (authUser?.username) {
      setValue('technician', authUser.username)
    }
  }, [authUser, setValue])

  useEffect(() => {
    if (open && !watch('date')) {
      setValue('date', getToday())
    }
  }, [open, setValue, watch])

  useEffect(() => {
    if (!elevators || elevators.length === 0) {
      replace([])
      return
    }

    const only =
      presetElevatorId && presetLocationId && selectedLocationId === presetLocationId && !showAllRef.current
        ? elevators.find((elevator) => elevator.id === presetElevatorId)
        : undefined
    replace(
      (only ? [only] : elevators).map((elevator) => ({
        elevator_label: elevator.label,
        elevator_id: elevator.id,
        status: 'O.K.',
        comment: '',
        ...emptyFindingDraft(),
      }))
    )
  }, [elevators, replace, presetElevatorId, presetLocationId, selectedLocationId])

  // "Prefill from last RMS": copies comments (per elevator) and the general note into EMPTY fields only; statuses, dates, signatures,
  // photos and faults are never copied. Nothing is saved: the user edits and saves a new visit as usual.
  const prefillFromLast = async () => {
    if (!selectedLocationId || prefillLoading) return
    setPrefillLoading(true)
    try {
      const data = await getRmsPrefill(selectedLocationId)
      if (!data.found) {
        toast.info(t('create.prefill.nothing'))
        return
      }
      const lastComments = new Map((data.items ?? []).map((item) => [item.elevator_label, item.comment]))
      ;(watch('items') ?? []).forEach((item, index) => {
        const comment = lastComments.get(item.elevator_label)
        if (comment && !item.comment?.trim()) setValue(`items.${index}.comment`, comment, { shouldDirty: true })
      })
      if (data.notes_general && !watch('notes')?.trim()) setValue('notes', data.notes_general, { shouldDirty: true })
      const date = data.visit_date ? new Date(data.visit_date).toLocaleDateString(getLocale()) : ''
      toast.success(t('create.prefill.done', { date }))
    } catch {
      toast.error(t('create.prefill.failed'))
    } finally {
      setPrefillLoading(false)
    }
  }

  const addOtherElevators = () => {
    showAllRef.current = true
    setShowAllElevators(true)
    append(hiddenElevators.map((elevator) => ({ elevator_label: elevator.label, elevator_id: elevator.id, status: 'O.K.', comment: '', ...emptyFindingDraft() })))
  }

  useEffect(() => {
    if (!open || !presetLocationId || selectedLocationId === presetLocationId) return
    const preset = (locations ?? []).find((location) => location.id === presetLocationId)
    if (!preset) return
    setSelectedLocationId(preset.id)
    setValue('address', preset.address || preset.name)
  }, [open, presetLocationId, locations, selectedLocationId, setValue])

  const filteredLocations = useMemo(() => {
    const list = locations ?? []
    const query = locationSearch.trim().toLowerCase()
    if (!query) return []
    return list.filter((location) =>
      (location.address || '').toLowerCase().includes(query) ||
      (location.name || '').toLowerCase().includes(query)
    )
  }, [locationSearch, locations])

  const resolveLocation = (value: string) => {
    const list = locations ?? []
    const target = value.trim().toLowerCase()
    return list.find((location) =>
      (location.address || '').toLowerCase() === target ||
      (location.name || '').toLowerCase() === target
    )
  }

  const handleLocationSelect = (value: string) => {
    const location = resolveLocation(value)
    if (location) {
      setSelectedLocationId(location.id)
      setValue('address', location.address || location.name)
      setLocationSearch(location.address || location.name)
    } else {
      setSelectedLocationId(null)
    }
  }

  const onSubmit = handleSubmit(async (values) => {
    const location = resolveLocation(values.address)
    if (!location) {
      setError('address', { message: t('create.errors.locationNotFound') })
      return
    }

    if (fields.length === 0 && !values.notes.trim()) {
      setError('notes', { message: t('create.errors.noteOrElevatorsRequired', { context: unitsCtx }) })
      return
    }

    // A repair status needs a description of the fault (it becomes a tracked finding for that elevator)
    const missingFindings = missingFindingDescriptions(values.items)
    if (missingFindings.length > 0) {
      setShowFindingErrors(true)
      toast.error(tFindings('form.toastMissing'))
      return
    }

    // The technician signature locks the report; the client signs now (name + role required) or later. Check BEFORE anything is
    // created so a retry never leaves a half-done visit
    const techSignature = techSignatureRef.current?.getPngDataUrl() || null
    const client = evaluateClientSignature(clientBlockRef.current?.read())
    if (!techSignature) {
      toast.error(t('create.toast.signaturesRequired'))
      return
    }
    if (!client.ok) {
      toast.error(t(`signature:errors.${client.problem}`))
      return
    }

    const payload: CreateRmsPayload = {
      client_request_id: requestIdRef.current,
      location_id: location.id,
      visit_date: values.date,
      rms_month: buildRmsMonth(values.rms_period),
      notes_general: values.notes || undefined,
      items: values.items.map((item) => ({
        elevator_label: item.elevator_label,
        ...(item.elevator_id ? { elevator_id: item.elevator_id } : {}),
        status: item.status as (typeof statusOptions)[number]['value'],
        comment: item.comment || '',
      })),
      findings: buildFindingEntries(values.items),
    }
    if (payload.findings?.length === 0) delete payload.findings
    const reportedFixed = values.items
      .flatMap((item) => openFaultsFor(item.elevator_label))
      .filter((fault) => fixedFindingIds.includes(fault.id))
      .map((fault) => ({ finding_id: fault.id, action: 'fixed' as const }))
    if (reportedFixed.length > 0) payload.finding_updates = reportedFixed

    // No connection (or it dies halfway): keep the whole entry on this device, it is sent automatically later
    const saveOnDevice = async (serverId: number | null, afterFailedAttempt: boolean) => {
      const { client_request_id: _id, ...rest } = payload
      void _id
      try {
        await enqueueItem({
          id: requestIdRef.current,
          kind: 'rms',
          payload: rest as unknown as Record<string, unknown>,
          signatures: { technician: signatureBlob(techSignature), client: client.signature ? signatureBlob(client.signature) : null, clientSigner: client.signer, language: i18n.language },
          serverId,
          label: location.name || values.address,
          afterFailedAttempt,
        })
        toast.success(t('offline:toast.saved'))
        closeModal(false)
      } catch (error) {
        console.error('[rms] could not save on device', error)
        toast.error(t('offline:toast.saveFailed'))
      }
    }

    if (isOffline() && canQueueOffline()) {
      await saveOnDevice(null, false)
      return
    }

    let createdId: number | null = null
    try {
      const result = await createRms.mutateAsync(payload)
      const rmsId = result?.id
      if (!rmsId) {
        toast.success(t('common:toast.sentSuccessfully'))
        closeModal(false)
        return
      }
      createdId = rmsId

      setIsSigning(true)
      await signReport({
        type: 'rms',
        id: rmsId,
        technician: techSignature,
        client: client.signature,
        clientSigner: client.signer,
        language: i18n.language,
      })
      toast.success(t('common:toast.sentSuccessfully'))
      closeModal(false)
    } catch (error) {
      if (isNetworkFailure(error) && canQueueOffline()) {
        await saveOnDevice(createdId, true)
        return
      }
      toast.error(error instanceof Error ? error.message : t('create.toast.saveFailed'))
    } finally {
      setIsSigning(false)
    }
  })

  const closeModal = (nextOpen: boolean) => {
    if (!nextOpen) {
      reset()
      setLocationSearch('')
      setSelectedLocationId(null)
      setShowAllElevators(false)
      showAllRef.current = false
      setIsSigned(false)
      setIsSigning(false)
      setShowFindingErrors(false)
      setFixedFindingIds([])
      requestIdRef.current = newRecordId()
      techSignatureRef.current?.clear()
      clientBlockRef.current?.clear()
    }
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={closeModal}>
      <DialogContent className="max-w-3xl p-0">
        <form onSubmit={onSubmit} className="flex flex-col max-h-[90vh]">
          <div className="px-6 py-4 border-b border-zinc-200 shrink-0">
            <DialogTitle>{t('create.title')}</DialogTitle>
            <DialogDescription>{t('create.description')}</DialogDescription>
            <OfflineNotice className="mt-2" />
          </div>

          <div className="relative flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-4">
            {isSigned ? (
              <div className="relative z-20 flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
                <span className="font-semibold">{t('create.status.signed')}</span>
                <span>{t('create.status.locked')}</span>
              </div>
            ) : null}
            {isSigned ? <div className="absolute inset-0 z-10 bg-white/60" /> : null}
            <FormSection title={t('create.sections.technicians.title')} description={t('create.sections.technicians.description')}>
                <FormGrid columns={2}>
                  <div className="space-y-2">
                    <FormLabel htmlFor="rms-technician">{t('create.labels.technician')}</FormLabel>
                    <Input id="rms-technician" readOnly {...register('technician')} />
                  </div>
                  <div className="space-y-2">
                    <FormLabel htmlFor="rms-second">{t('create.labels.secondTechnician')}</FormLabel>
                    <Input id="rms-second" list="rms-technicians" {...register('secondTechnician')} />
                    <datalist id="rms-technicians">
                      {(users ?? []).map((user) => (
                        <option key={user.id} value={user.username} />
                      ))}
                    </datalist>
                  </div>
                  <div className="space-y-2 md:col-span-2">
                    <FormLabel htmlFor="rms-address">{t('create.labels.address')}</FormLabel>
                    <Input
                      id="rms-address"
                      autoComplete="off"
                      {...register('address', {
                        required: t('create.errors.locationRequired'),
                        onChange: (event) => setLocationSearch(event.target.value),
                        onBlur: (event) => handleLocationSelect(event.target.value),
                      })}
                    />
                    {filteredLocations.length > 0 ? (
                      <ul className="mt-2 rounded-lg border border-zinc-200 bg-white text-sm">
                        {filteredLocations.slice(0, 5).map((location) => (
                          <li
                            key={location.id}
                            className="cursor-pointer px-3 py-2 hover:bg-zinc-50"
                            onClick={() => handleLocationSelect(location.address || location.name)}
                          >
                            <strong>{location.name}</strong>
                            <div className="text-xs text-zinc-500">{location.address}</div>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <FormError>{errors.address?.message}</FormError>
                  </div>
                </FormGrid>
              </FormSection>

            <FormSection title={t('create.sections.periods.title')} description={t('create.sections.periods.description')}>
                <FormGrid columns={1}>
                  <div className="space-y-2">
                    <FormLabel htmlFor="rms-period">{t('create.labels.period')}</FormLabel>
                    <Input id="rms-period" placeholder={t('create.placeholders.period')} {...register('rms_period')} />
                  </div>
                </FormGrid>
              </FormSection>

              <FormSection title={t('create.sections.components.title')} description={t('create.sections.components.description')}>
                <div className="space-y-2">
                  <div className="grid grid-cols-[2fr_1fr_1fr_2fr] items-end gap-2 text-xs font-semibold text-zinc-600" data-testid="component-checks-header">
                    <div />
                    <div>{t('create.componentStatus.ok')}</div>
                    <div>{t('create.componentStatus.faulty')}</div>
                    <div />
                  </div>
                  {componentChecks.map((check) => (
                    <div key={check.key} className="grid grid-cols-[2fr_1fr_1fr_2fr] items-center gap-2">
                      <div className="text-sm font-medium text-zinc-700">{t(check.labelKey)}</div>
                      <input type="radio" name={`${check.key}_status`} value="radi" aria-label={`${t(check.labelKey)}: ${t('create.componentStatus.ok')}`} />
                      <input type="radio" name={`${check.key}_status`} value="ne_radi" aria-label={`${t(check.labelKey)}: ${t('create.componentStatus.faulty')}`} />
                      <Input name={`${check.key}_comment`} placeholder={t('create.placeholders.comment')} />
                    </div>
                  ))}
                </div>
              </FormSection>

              <FormSection title={t('create.sections.elevators.title', { context: unitsCtx })} description={t('create.sections.elevators.description', { context: unitsCtx })}>
                {selectedLocationId && fields.length > 0 ? (
                  <div className="space-y-1">
                    <Button type="button" variant="outline" className="h-11 w-full sm:w-auto" onClick={prefillFromLast} disabled={prefillLoading} data-testid="prefill-rms">
                      {prefillLoading ? t('create.prefill.loading') : t('create.prefill.button')}
                    </Button>
                    <p className="text-xs text-zinc-500">{t('create.prefill.hint')}</p>
                  </div>
                ) : null}
                {elevatorsLoading ? (
                  <div className="text-sm text-zinc-500">{t('create.loading.elevators', { context: unitsCtx })}</div>
                ) : fields.length === 0 ? (
                  <div className="text-sm text-zinc-500">{t('create.empty.elevators', { context: unitsCtx })}</div>
                ) : (
                  <div className="space-y-3">
                    {fields.map((field, index) => (
                      <div key={field.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 p-3">
                        <span className="text-sm font-semibold text-zinc-700">{field.elevator_label}</span>
                        <UnitTypeBadge unit={unitOf(field.elevator_id)} />
                        <select
                          {...register(`items.${index}.status` as const)}
                          className="rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
                        >
                          {statusOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                              {t(option.labelKey, { context: unitCtx(unitOf(field.elevator_id)) })}
                            </option>
                          ))}
                        </select>
                        <Input
                          placeholder={t('create.placeholders.optionalComment')}
                          {...register(`items.${index}.comment` as const)}
                          className="flex-1 min-w-[220px]"
                        />
                        <WarrantyNotice warranties={warrantiesFor(field.elevator_label)} elevatorLabel={field.elevator_label} unit={unitOf(field.elevator_id)} />
                        <OpenFaultsNotice
                          idPrefix={`rms-open-${index}`}
                          elevatorLabel={field.elevator_label}
                          unit={unitOf(field.elevator_id)}
                          faults={openFaultsFor(field.elevator_label)}
                          mode="rms"
                          role={findingsRole}
                          fixedIds={fixedFindingIds}
                          onToggleFixed={(id, fixed) =>
                            setFixedFindingIds((prev) => (fixed ? [...new Set([...prev, id])] : prev.filter((value) => value !== id)))
                          }
                        />
                        {isRepairStatus(watchedItems?.[index]?.status) ? (
                          <FindingFields
                            idPrefix={`rms-finding-${index}`}
                            openFaults={openFaultsFor(field.elevator_label)}
                            elevatorLabel={field.elevator_label}
                            status={watchedItems[index].status}
                            values={watchedItems[index]}
                            showError={showFindingErrors}
                            onChange={(patch) => {
                              for (const [key, value] of Object.entries(patch)) {
                                setValue(`items.${index}.${key}` as `items.${number}.finding_description`, value as string, { shouldDirty: true })
                              }
                            }}
                          />
                        ) : null}
                      </div>
                    ))}
                    {hiddenElevators.length > 0 ? (
                      <Button type="button" variant="outline" className="h-11 w-full" onClick={addOtherElevators}>
                        {t('create.actions.addOtherElevators', { n: hiddenElevators.length, context: unitsCtx })}
                      </Button>
                    ) : null}
                  </div>
                )}
              </FormSection>

              <FormSection title={t('create.sections.notes.title')} description={t('create.sections.notes.description')}>
                <FormGrid columns={2}>
                  <div className="space-y-2">
                    <FormLabel htmlFor="rms-notes" optional>
                      {t('create.labels.generalNote')}
                    </FormLabel>
                    <textarea
                      id="rms-notes"
                      rows={4}
                      {...register('notes')}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
                    />
                    <FormError>{errors.notes?.message}</FormError>
                  </div>
                  <div className="space-y-2">
                    <FormLabel htmlFor="rms-status">{t('create.labels.status')}</FormLabel>
                    <select
                      id="rms-status"
                      {...register('status')}
                      className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
                    >
                      {statusOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {t(option.labelKey)}
                        </option>
                      ))}
                    </select>
                  </div>
                </FormGrid>
              </FormSection>

              <FormSection title={t('create.sections.documents.title')} description={t('create.sections.documents.description')}>
                <Input type="file" multiple />
              </FormSection>

            <FormSection title={t('create.sections.date.title')} description={t('create.sections.date.description')}>
              <div className="space-y-2">
                <FormLabel htmlFor="rms-date">{t('create.labels.date')}</FormLabel>
                <Input id="rms-date" type="date" {...register('date', { required: t('create.errors.dateRequired') })} />
                <FormError>{errors.date?.message}</FormError>
              </div>
            </FormSection>

            <FormSection title={t('create.sections.signatures.title')} description={t('create.sections.signatures.description')}>
              <div className="grid gap-4 md:grid-cols-2">
                <SignaturePad
                  ref={techSignatureRef}
                  label={t('create.labels.signatureTechnician')}
                  clearLabel={t('create.actions.clearSignature')}
                  disabled={isSigned}
                />
                <ClientSignatureBlock ref={clientBlockRef} idPrefix="rms" disabled={isSigned} />
              </div>
            </FormSection>

          </div>

          <div className="px-6 py-4 border-t border-zinc-200 shrink-0 bg-white">
            <FormActions>
              <Button type="button" variant="ghost" onClick={() => closeModal(false)}>
                {t('create.actions.cancel')}
              </Button>
              <Button type="submit" disabled={createRms.isPending || isSigning || isSigned}>
                {isSigning ? t('create.actions.signing') : createRms.isPending ? t('create.actions.saving') : t('create.actions.submit')}
              </Button>
            </FormActions>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default RmsCreateModal
