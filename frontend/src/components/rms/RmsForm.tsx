import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { useFieldArray, useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Card } from '../ui/card'
import DraftStatus from '../drafts/DraftStatus'
import { useFormDraft, type DraftSnapshot } from '../../hooks/useFormDraft'
import type { DraftRecord } from '../../lib/drafts/draftCore'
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
import ClientSignatureBlock, { type ClientSignatureBlockHandle, type ClientSignatureValue } from '../signature/ClientSignatureBlock'
import i18n from '../../i18n'
import { evaluateClientSignature } from '../../lib/reportSignatures'
import { signReport, type CreateRmsPayload } from '../../services/api'
import { canQueueOffline, enqueueItem, isNetworkFailure, isOffline, newRecordId, signatureBlob } from '../../lib/offline/enqueue'
import { RMS_STATUS } from '../../lib/rmsStatus'
import FindingFields from '../findings/FindingFields'
import OpenFaultsSummary from '../findings/OpenFaultsSummary'
import RmsFaultAnswers from '../findings/RmsFaultAnswers'
import WarrantyNotice from '../warranties/WarrantyNotice'
import { useActiveWarrantiesForLocation } from '../../hooks/queries/useWarranties'
import { useOpenFindingsForLocation } from '../../hooks/queries/useFindings'
import { buildFindingEntries, emptyFindingDraft, faultsOfElevator, isRepairStatus, missingFindingDescriptions, unansweredFaultIds, type FindingDraft, type RmsFaultAnswer } from '../../lib/findings'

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

/** Everything of the form that a draft keeps (signatures as PNG data URLs; RMS has no photos). */
export type RmsDraftData = {
  values: RmsFormValues
  locationId: number | null
  locationSearch: string
  showAll: boolean
  preset: { locationId: number | null; elevatorId: number | null }
  faultAnswers: Record<number, RmsFaultAnswer>
  techSignature: string | null
  client: ClientSignatureValue | null
}

interface RmsFormProps {
  /** a saved draft to continue (null = a new form) */
  draft: DraftRecord<RmsDraftData> | null
  /** Optional: preselect this location (QR scan, location profile) */
  presetLocationId?: number | null
  /** Optional: with presetLocationId, start with only this elevator in the list (QR scan); the rest can be added. */
  presetElevatorId?: number | null
  /** the first write of a NEW draft happened: the page moves from /new to /draft/:id */
  onDraftCreated?: (id: string) => void
  /** leave the page (back to where the user came from) */
  onLeave: () => void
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

function RmsForm({ draft, presetLocationId: presetLocationProp, presetElevatorId: presetElevatorProp, onDraftCreated, onLeave }: RmsFormProps) {
  // a restored draft keeps the preset it was started with
  const presetLocationId = draft ? draft.data.preset.locationId : (presetLocationProp ?? null)
  const presetElevatorId = draft ? draft.data.preset.elevatorId : (presetElevatorProp ?? null)
  const { t } = useTranslation('rms')
  const { t: tFindings } = useTranslation('findings')
  const { t: tDrafts } = useTranslation('drafts')
  const { data: locations } = useLocations()
  const { data: users } = useUsers()
  const authUser = useAuthStore((state) => state.user)
  const createRms = useCreateRms()
  const [locationSearch, setLocationSearch] = useState(draft?.data.locationSearch ?? '')
  const [selectedLocationId, setSelectedLocationId] = useState<number | null>(draft?.data.locationId ?? null)
  const [isSigned] = useState(false)
  const [isSigning, setIsSigning] = useState(false)
  // set when the user tried to save with a repair status but no description of the fault
  const [showFindingErrors, setShowFindingErrors] = useState(false)
  // answer per already open fault (required for every fault of the elevators in this RMS; an RMS never resolves a fault)
  const [faultAnswers, setFaultAnswers] = useState<Record<number, RmsFaultAnswer | undefined>>(draft?.data.faultAnswers ?? {})
  // set when the user tried to save with unanswered open faults
  const [showAnswerErrors, setShowAnswerErrors] = useState(false)
  const techSignatureRef = useRef<SignaturePadHandle | null>(null)
  const clientBlockRef = useRef<ClientSignatureBlockHandle | null>(null)
  // one id per record: every retry (also after a lost connection) re-sends it, so the server never stores the visit twice
  const requestIdRef = useRef<string>(draft?.id ?? newRecordId())

  const {
    register,
    handleSubmit,
    control,
    getValues,
    setValue,
    watch,
    setError,
    formState: { errors },
  } = useForm<RmsFormValues>({
    defaultValues: draft?.data.values ?? {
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
  // a reopened draft re-reads the faults from the server (someone may have closed one meanwhile)
  const { data: openFaultsData, isFetching: openFaultsFetching, isError: openFaultsError } = useOpenFindingsForLocation(selectedLocationId, { fresh: Boolean(draft) })
  const { data: activeWarrantyData } = useActiveWarrantiesForLocation(selectedLocationId)
  const unitsCtx = setCtx(elevators) // 'mixed' once the location has an escalator (generic "units" wording)
  const unitOf = (id?: number) => (id ? elevators?.find((elevator) => elevator.id === id) : undefined)
  const warrantiesFor = (label: string) => (activeWarrantyData?.items ?? []).filter((warranty) => warranty.elevator_label === label)
  const openFaults = openFaultsData?.items ?? []
  const openFaultsFor = (elevator: { elevator_id?: number; elevator_label: string }) => faultsOfElevator(openFaults, elevator)
  const { fields, replace, append } = useFieldArray({ control, name: 'items' })
  const watchedItems = watch('items')
  // Exact-elevator preselection (QR scan): only that elevator, until the user adds the others
  const [showAllElevators, setShowAllElevators] = useState(draft?.data.showAll ?? false)
  const showAllRef = useRef(draft?.data.showAll ?? false)
  // items of a restored draft: kept (merged with the elevators the location has now) instead of being replaced by a fresh list
  const restoredItemsRef = useRef<RmsFormValues['items'] | null>(draft ? draft.data.values.items : null)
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
    if (!watch('date')) {
      setValue('date', getToday())
    }
  }, [setValue, watch])

  useEffect(() => {
    const saved = restoredItemsRef.current
    if (saved) {
      // draft restored: wait for the elevators, then keep the saved rows of elevators that still exist and add new ones
      if (!elevators) return
      restoredItemsRef.current = null
      if (elevators.length === 0) {
        replace([])
        return
      }
      const known = saved.filter((item) => elevators.some((elevator) => elevator.id === item.elevator_id))
      const presetOnly = Boolean(presetElevatorId && presetLocationId && selectedLocationId === presetLocationId && !showAllRef.current)
      const added = presetOnly
        ? []
        : elevators
            .filter((elevator) => !saved.some((item) => item.elevator_id === elevator.id))
            .map((elevator) => ({ elevator_label: elevator.label, elevator_id: elevator.id, status: 'O.K.', comment: '', ...emptyFindingDraft() }))
      replace([...known, ...added])
      return
    }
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

  const addOtherElevators = () => {
    showAllRef.current = true
    setShowAllElevators(true)
    append(hiddenElevators.map((elevator) => ({ elevator_label: elevator.label, elevator_id: elevator.id, status: 'O.K.', comment: '', ...emptyFindingDraft() })))
  }

  // the preset is applied once (a restored draft already has its own location)
  const presetAppliedRef = useRef(Boolean(draft))
  useEffect(() => {
    if (presetAppliedRef.current || !presetLocationId) return
    const preset = (locations ?? []).find((location) => location.id === presetLocationId)
    if (!preset) return
    presetAppliedRef.current = true
    setSelectedLocationId(preset.id)
    setValue('address', preset.address || preset.name)
  }, [presetLocationId, locations, setValue])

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

  // ---- device-local draft (autosave) ----
  const hasMeaning = (values: RmsFormValues, techSignature: string | null, client: ClientSignatureValue | null) =>
    Boolean(
      values.secondTechnician?.trim() ||
        values.notes?.trim() ||
        values.rms_period?.trim() ||
        values.status !== 'O.K.' ||
        values.items?.some(
          (item) =>
            item.status !== 'O.K.' ||
            item.comment?.trim() ||
            item.finding_description?.trim() ||
            item.finding_part_note?.trim() ||
            item.finding_skip ||
            (item.finding_extra ?? []).some((extra) => extra.description?.trim() || extra.part_note?.trim())
        ) ||
        Object.keys(faultAnswers).length > 0 ||
        techSignature ||
        (client && (client.signature || client.name.trim() || client.role.trim() || client.absent))
    )
  const collectDraft = (): DraftSnapshot<RmsDraftData> => {
    const values = getValues()
    const techPad = techSignatureRef.current
    const techSignature = techPad && !techPad.isEmpty() ? techPad.getPngDataUrl() : null
    const client = clientBlockRef.current?.snapshot() ?? null
    const clientOk = evaluateClientSignature(clientBlockRef.current?.read()).ok
    const locationName = (locations ?? []).find((location) => location.id === selectedLocationId)?.name ?? ''
    const answers: Record<number, RmsFaultAnswer> = {}
    for (const [id, answer] of Object.entries(faultAnswers)) if (answer) answers[Number(id)] = answer
    return {
      data: {
        values: JSON.parse(JSON.stringify(values)) as RmsFormValues,
        locationId: selectedLocationId,
        locationSearch,
        showAll: showAllRef.current,
        preset: { locationId: presetLocationId, elevatorId: presetElevatorId },
        faultAnswers: answers,
        techSignature,
        client,
      },
      photos: [],
      title: locationName,
      date: values.date || null,
      progress: { done: [Boolean(selectedLocationId), Boolean(techSignature), clientOk].filter(Boolean).length, total: 3 },
      meaningful: Boolean(hasMeaning(values, techSignature, client)),
    }
  }
  const draftApi = useFormDraft<RmsDraftData>({
    kind: 'rms',
    draftId: requestIdRef.current,
    collect: collectDraft,
    existing: draft ? { createdAt: draft.createdAt } : null,
    onCreated: onDraftCreated,
  })
  const { schedule: scheduleDraft, markClean } = draftApi
  // state that is not a plain form input: every change schedules a save (identical state is skipped by the fingerprint)
  useEffect(() => {
    scheduleDraft()
  }, [faultAnswers, selectedLocationId, showAllElevators, fields.length, locations, scheduleDraft])

  // restore the drawn signatures once (the pads are mounted and sized by now)
  const restoredRef = useRef(false)
  useEffect(() => {
    if (!draft || restoredRef.current) return
    restoredRef.current = true
    void (async () => {
      if (draft.data.techSignature) await techSignatureRef.current?.restore(draft.data.techSignature)
      if (draft.data.client) await clientBlockRef.current?.restore(draft.data.client)
      markClean()
    })()
  }, [draft, markClean])

  // faults closed by someone else while the draft was on the phone: their answers are dropped silently
  useEffect(() => {
    if (!draft || !openFaultsData || openFaultsFetching || openFaultsError) return
    const openIds = new Set(openFaultsData.items.map((fault) => fault.id))
    setFaultAnswers((prev) => {
      const kept = Object.entries(prev).filter(([id]) => openIds.has(Number(id)))
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept.map(([id, answer]) => [Number(id), answer]))
    })
  }, [draft, openFaultsData, openFaultsFetching, openFaultsError])

  // the record was accepted (server or outbox): only now the draft is deleted
  const finish = useCallback(async () => {
    await draftApi.discard()
    onLeave()
  }, [draftApi, onLeave])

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

    // Every open fault of the elevators in this RMS needs an answer (still the same / waiting for part / in progress)
    const unanswered = unansweredFaultIds(openFaults, values.items, faultAnswers)
    if (unanswered.length > 0) {
      setShowAnswerErrors(true)
      toast.error(tFindings('answers.toastMissing', { count: unanswered.length }))
      window.setTimeout(() => document.querySelector('[data-unanswered="true"]')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50)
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
    const answered = values.items
      .flatMap((item) => openFaultsFor(item))
      .flatMap((fault) => (faultAnswers[fault.id] ? [{ finding_id: fault.id, action: faultAnswers[fault.id] as RmsFaultAnswer }] : []))
    if (answered.length > 0) payload.finding_updates = answered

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
        await finish()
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
        await finish()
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
      await finish()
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

  return (
    <Card className="mx-auto w-full max-w-3xl overflow-hidden p-0" data-testid="rms-form-page">
        <form onSubmit={onSubmit} onChange={scheduleDraft} onInput={scheduleDraft} onClick={scheduleDraft} className="flex flex-col">
          <div className="border-b border-zinc-200 px-4 py-4 sm:px-6">
            <div className="flex items-start gap-2">
              <Button type="button" variant="ghost" size="sm" className="-ml-2 h-11 shrink-0" onClick={onLeave} data-testid="form-back" aria-label={tDrafts('actions.back')}>
                <ArrowLeft className="h-4 w-4" />
                <span className="hidden sm:inline">{tDrafts('actions.back')}</span>
              </Button>
              <div className="min-w-0">
                <h1 className="text-lg font-semibold text-zinc-900">{t('create.title')}</h1>
                <p className="text-sm text-zinc-500">{t('create.description')}</p>
              </div>
            </div>
            <OfflineNotice className="mt-2" />
            <div className="mt-2">
              <DraftStatus status={draftApi.status} savedAt={draftApi.savedAt} />
            </div>
          </div>

          <div className="relative space-y-4 px-4 py-4 sm:px-6">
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

            {selectedLocationId ? <OpenFaultsSummary faults={openFaults} units={elevators} /> : null}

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
                          className="w-full min-w-0 max-w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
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
                        <RmsFaultAnswers
                          idPrefix={`rms-open-${index}`}
                          elevatorLabel={field.elevator_label}
                          unit={unitOf(field.elevator_id)}
                          faults={openFaultsFor(field)}
                          answers={faultAnswers}
                          showErrors={showAnswerErrors}
                          onAnswer={(id, answer) => setFaultAnswers((prev) => ({ ...prev, [id]: answer }))}
                        />
                        {isRepairStatus(watchedItems?.[index]?.status) ? (
                          <FindingFields
                            idPrefix={`rms-finding-${index}`}
                            openFaults={openFaultsFor(field)}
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
                  onChange={() => scheduleDraft()}
                />
                <ClientSignatureBlock ref={clientBlockRef} idPrefix="rms" disabled={isSigned} onChange={scheduleDraft} />
              </div>
            </FormSection>

          </div>

          <div className="sticky bottom-0 z-20 border-t border-zinc-200 bg-white px-4 py-3 sm:px-6">
            <FormActions>
              <Button type="button" variant="ghost" className="h-11" onClick={onLeave} data-testid="form-leave">
                {tDrafts('actions.back')}
              </Button>
              <Button type="submit" disabled={createRms.isPending || isSigning || isSigned}>
                {isSigning ? t('create.actions.signing') : createRms.isPending ? t('create.actions.saving') : t('create.actions.submit')}
              </Button>
            </FormActions>
          </div>
        </form>
    </Card>
  )
}

export default RmsForm
