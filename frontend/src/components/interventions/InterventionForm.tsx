import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { useFieldArray, useForm } from 'react-hook-form'
import { toast } from 'sonner'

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
import { useCreateIntervention } from '../../hooks/mutations/useCreateIntervention'
import SignaturePad, { type SignaturePadHandle } from '../SignaturePad'
import PhotoPicker from '../photos/PhotoPicker'
import { usePhotoQueue } from '../../hooks/usePhotoQueue'
import { getInterventionPrefill, signReport, type CreateInterventionPayload } from '../../services/api'
import ClientSignatureBlock, { type ClientSignatureBlockHandle, type ClientSignatureValue } from '../signature/ClientSignatureBlock'
import i18n from '../../i18n'
import { evaluateClientSignature } from '../../lib/reportSignatures'
import { canQueueOffline, enqueueItem, isNetworkFailure, isOffline, newRecordId, signatureBlob } from '../../lib/offline/enqueue'
import { INTERVENTION_STATUS_VALUES, rmsStatusLabel } from '../../lib/rmsStatus'
import { useTranslation } from 'react-i18next'
import FindingFields from '../findings/FindingFields'
import ResolveFaultsChecklist from '../findings/ResolveFaultsChecklist'
import WarrantyNotice from '../warranties/WarrantyNotice'
import { useActiveWarrantiesForLocation } from '../../hooks/queries/useWarranties'
import { useOpenFindingsForLocation } from '../../hooks/queries/useFindings'
import WorkLinesField from '../work-lines/WorkLinesField'
import { countFilledRows, draftsFromWorkLines, toWorkLinePayload, validateWorkLines, type WorkLineDraft } from '../../lib/workLines'
import { buildFindingEntries, emptyFindingDraft, faultsOfElevator, isRepairStatus, missingFindingDescriptions, type FindingDraft } from '../../lib/findings'

interface InterventionFormValues {
  technician: string
  second_technician: string
  location: string
  notes: string
  date: string
  status: string
  elevator_items: Array<{ elevator_label: string; elevator_id?: number; status: string; comment: string } & FindingDraft>
}

/** Everything of the form that a draft keeps (photos are stored next to it as Blobs, signatures as PNG data URLs). */
export type InterventionDraftData = {
  values: InterventionFormValues
  locationId: number | null
  locationSearch: string
  showAll: boolean
  preset: { locationId: number | null; elevatorId: number | null }
  resolvedFindingIds: number[]
  workLines: WorkLineDraft[]
  techSignature: string | null
  client: ClientSignatureValue | null
}

interface InterventionFormProps {
  /** a saved draft to continue (null = a new form) */
  draft: DraftRecord<InterventionDraftData> | null
  /** Optional: preselect this location (QR scan, location profile) */
  presetLocationId?: number | null
  /** Optional: with presetLocationId, start with only this elevator in the list (QR scan); the rest can be added. */
  presetElevatorId?: number | null
  /** the first write of a NEW draft happened: the page moves from /new to /draft/:id */
  onDraftCreated?: (id: string) => void
  /** leave the page (back to where the user came from) */
  onLeave: () => void
}

const statusOptions = INTERVENTION_STATUS_VALUES

const today = () => new Date().toISOString().slice(0, 10)

function InterventionForm({ draft, presetLocationId: presetLocationProp, presetElevatorId: presetElevatorProp, onDraftCreated, onLeave }: InterventionFormProps) {
  const { t } = useTranslation()
  const { t: tDrafts } = useTranslation('drafts')
  // a restored draft keeps the preset it was started with
  const presetLocationId = draft ? draft.data.preset.locationId : (presetLocationProp ?? null)
  const presetElevatorId = draft ? draft.data.preset.elevatorId : (presetElevatorProp ?? null)

  const { data: locations } = useLocations()
  const { data: users } = useUsers()
  const authUser = useAuthStore((state) => state.user)
  const createIntervention = useCreateIntervention()
  const [locationSearch, setLocationSearch] = useState(draft?.data.locationSearch ?? '')
  const [selectedLocationId, setSelectedLocationId] = useState<number | null>(draft?.data.locationId ?? null)
  const photos = usePhotoQueue()
  // set once the intervention exists, so a retry after a failed photo/signature never creates a second one
  const [createdId, setCreatedId] = useState<number | null>(null)
  const [isSigned] = useState(false)
  const [isSigning, setIsSigning] = useState(false)
  // set when the user tried to save with a repair status but no description of the fault
  const [showFindingErrors, setShowFindingErrors] = useState(false)
  // open faults the technician ticked under "This intervention resolves:" (each gets a resolved event linked to this intervention)
  const [resolvedFindingIds, setResolvedFindingIds] = useState<number[]>(draft?.data.resolvedFindingIds ?? [])
  // label of the elevator row whose "prefill from last intervention" request is running
  const [prefillingLabel, setPrefillingLabel] = useState<string | null>(null)
  // work / material table (popup); sent with the create request, locked once the intervention is signed
  const [workLines, setWorkLines] = useState<WorkLineDraft[]>(draft?.data.workLines ?? [])
  const techSignatureRef = useRef<SignaturePadHandle | null>(null)
  const clientBlockRef = useRef<ClientSignatureBlockHandle | null>(null)
  // one id per record: every retry (also after a lost connection) re-sends it, so the server never stores it twice
  const requestIdRef = useRef<string>(draft?.id ?? newRecordId())
  // what was submitted, so "save on this device" can be done from any step (create / photos / sign)
  const draftRef = useRef<{ payload: CreateInterventionPayload; label: string } | null>(null)

  const {
    register,
    control,
    handleSubmit,
    getValues,
    watch,
    setValue,
    setError,
    formState: { errors },
  } = useForm<InterventionFormValues>({
    defaultValues: draft?.data.values ?? {
      technician: '',
      second_technician: '',
      location: '',
      notes: '',
      date: today(),
      status: 'O.K.',
      elevator_items: [],
    },
  })

  const { data: elevators } = useLocationElevators(selectedLocationId ?? undefined)
  // open faults of the chosen location; offline / failed = no notice (never blocks the form)
  // a reopened draft re-reads the faults from the server (someone may have closed one meanwhile)
  const { data: openFaultsData, isFetching: openFaultsFetching, isError: openFaultsError } = useOpenFindingsForLocation(selectedLocationId, { fresh: Boolean(draft) })
  const unitsCtx = setCtx(elevators) // 'mixed' once the location has an escalator (generic "units" wording)
  const unitOf = (id?: number) => (id ? elevators?.find((elevator) => elevator.id === id) : undefined)
  const openFaultsFor = (elevator: { elevator_id?: number; elevator_label: string }) => faultsOfElevator(openFaultsData?.items ?? [], elevator)
  // warranties in force on the chosen location: an info notice per elevator ("repair may be covered"); hidden when unavailable
  const { data: activeWarrantyData } = useActiveWarrantiesForLocation(selectedLocationId)
  const warrantiesFor = (label: string) => (activeWarrantyData?.items ?? []).filter((warranty) => warranty.elevator_label === label)
  const { fields, replace, append } = useFieldArray({ control, name: 'elevator_items' })
  const watchedItems = watch('elevator_items')
  // Exact-elevator preselection (QR scan): only that elevator, until the user adds the others
  const [showAllElevators, setShowAllElevators] = useState(draft?.data.showAll ?? false)
  const showAllRef = useRef(draft?.data.showAll ?? false)
  // items of a restored draft: kept (merged with the elevators the location has now) instead of being replaced by a fresh list
  const restoredItemsRef = useRef<InterventionFormValues['elevator_items'] | null>(draft ? draft.data.values.elevator_items : null)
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
      setValue('date', today())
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

  // "Prefill from last intervention of this elevator": copies description, this elevator's comment and the work lines into EMPTY
  // fields only; statuses, dates, signatures, photos and faults are never copied. A new intervention is created on save.
  const prefillFromLast = async (label: string, index: number) => {
    if (!selectedLocationId || prefillingLabel) return
    setPrefillingLabel(label)
    try {
      const data = await getInterventionPrefill(selectedLocationId, label)
      if (!data.found) {
        toast.info(t('interventions:interventionCreateModal.prefill.nothing', { context: unitCtx(unitOf(watchedItems?.[index]?.elevator_id)) }))
        return
      }
      const comment = (data.items ?? []).find((item) => item.elevator_label === label)?.comment
      if (comment && !watch(`elevator_items.${index}.comment`)?.trim()) setValue(`elevator_items.${index}.comment`, comment, { shouldDirty: true })
      if (data.notes && !watch('notes')?.trim()) setValue('notes', data.notes, { shouldDirty: true })
      if ((data.work_lines ?? []).length > 0 && countFilledRows(workLines) === 0) setWorkLines(draftsFromWorkLines(data.work_lines))
      toast.success(t('interventions:interventionCreateModal.prefill.done', { context: unitCtx(unitOf(watchedItems?.[index]?.elevator_id)) }))
    } catch {
      toast.error(t('interventions:interventionCreateModal.prefill.failed'))
    } finally {
      setPrefillingLabel(null)
    }
  }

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
    setValue('location', preset.name)
  }, [presetLocationId, locations, setValue])

  const filteredLocations = useMemo(() => {
    const list = locations ?? []
    const query = locationSearch.trim().toLowerCase()
    if (!query) return []
    return list.filter((location) =>
      (location.name || '').toLowerCase().includes(query) ||
      (location.address || '').toLowerCase().includes(query)
    )
  }, [locationSearch, locations])

  const resolveLocation = (value: string) => {
    const list = locations ?? []
    const target = value.trim()
    return list.find((location) => location.name === target) || null
  }

  const handleLocationSelect = (value: string) => {
    const location = resolveLocation(value)
    if (location) {
      setSelectedLocationId(location.id)
      setValue('location', location.name)
      setLocationSearch(location.name)
    } else {
      setSelectedLocationId(null)
    }
  }

  // ---- device-local draft (autosave) ----
  const hasMeaning = (values: InterventionFormValues, techSignature: string | null, client: ClientSignatureValue | null) =>
    Boolean(
      values.second_technician?.trim() ||
        values.notes?.trim() ||
        values.status !== 'O.K.' ||
        values.elevator_items?.some(
          (item) =>
            item.status !== 'O.K.' ||
            item.comment?.trim() ||
            item.finding_description?.trim() ||
            item.finding_part_note?.trim() ||
            item.finding_skip ||
            (item.finding_extra ?? []).some((extra) => extra.description?.trim() || extra.part_note?.trim())
        ) ||
        resolvedFindingIds.length > 0 ||
        countFilledRows(workLines) > 0 ||
        photos.items.length > 0 ||
        techSignature ||
        (client && (client.signature || client.name.trim() || client.role.trim() || client.absent))
    )
  const collectDraft = (): DraftSnapshot<InterventionDraftData> => {
    const values = getValues()
    const techPad = techSignatureRef.current
    const techSignature = techPad && !techPad.isEmpty() ? techPad.getPngDataUrl() : null
    const client = clientBlockRef.current?.snapshot() ?? null
    const clientOk = evaluateClientSignature(clientBlockRef.current?.read()).ok
    const locationName = (locations ?? []).find((location) => location.id === selectedLocationId)?.name ?? ''
    return {
      data: {
        values: JSON.parse(JSON.stringify(values)) as InterventionFormValues,
        locationId: selectedLocationId,
        locationSearch,
        showAll: showAllRef.current,
        preset: { locationId: presetLocationId, elevatorId: presetElevatorId },
        resolvedFindingIds,
        workLines: JSON.parse(JSON.stringify(workLines)) as WorkLineDraft[],
        techSignature,
        client,
      },
      photos: photos.draftSnapshot(),
      title: locationName,
      date: values.date || null,
      progress: { done: [Boolean(selectedLocationId), Boolean(techSignature), clientOk].filter(Boolean).length, total: 3 },
      meaningful: Boolean(hasMeaning(values, techSignature, client)),
    }
  }
  const draftApi = useFormDraft<InterventionDraftData>({
    kind: 'intervention',
    draftId: requestIdRef.current,
    collect: collectDraft,
    existing: draft ? { createdAt: draft.createdAt } : null,
    onCreated: onDraftCreated,
  })
  const { schedule: scheduleDraft, markClean } = draftApi
  // state that is not a plain form input: every change schedules a save (identical state is skipped by the fingerprint)
  useEffect(() => {
    scheduleDraft()
  }, [resolvedFindingIds, workLines, photos.items, selectedLocationId, showAllElevators, fields.length, locations, scheduleDraft])

  // restore the drawn signatures and the photos once (the pads are mounted and sized by now)
  const restoredRef = useRef(false)
  useEffect(() => {
    if (!draft || restoredRef.current) return
    restoredRef.current = true
    photos.restore(draft.photos)
    void (async () => {
      if (draft.data.techSignature) await techSignatureRef.current?.restore(draft.data.techSignature)
      if (draft.data.client) await clientBlockRef.current?.restore(draft.data.client)
      markClean()
    })()
  }, [draft, markClean, photos])

  // faults closed by someone else while the draft was on the phone: the tick for them is dropped silently
  useEffect(() => {
    if (!draft || !openFaultsData || openFaultsFetching || openFaultsError) return
    const openIds = new Set(openFaultsData.items.map((fault) => fault.id))
    setResolvedFindingIds((prev) => (prev.every((id) => openIds.has(id)) ? prev : prev.filter((id) => openIds.has(id))))
  }, [draft, openFaultsData, openFaultsFetching, openFaultsError])

  // the record was accepted (server or outbox): only now the draft is deleted
  const finish = useCallback(async () => {
    await draftApi.discard()
    onLeave()
  }, [draftApi, onLeave])

  const onSubmit = handleSubmit(async (values) => {
    const location = resolveLocation(values.location)
    if (!location) {
      setError('location', { message: t('interventions:interventionCreateModal.locationNotFound') })
      return
    }

    if (photos.items.some((item) => item.status === 'processing')) {
      toast.error(t('interventions:photos.status.processing'))
      return
    }

    // A repair status needs a description of the fault (it becomes a tracked finding for that elevator)
    if (missingFindingDescriptions(values.elevator_items).length > 0) {
      setShowFindingErrors(true)
      toast.error(t('findings:form.toastMissing'))
      return
    }

    // Work / material rows were validated in the popup; check again so nothing half-valid is ever sent
    const lineProblem = validateWorkLines(workLines)
    if (lineProblem) {
      toast.error(t(`workLines:errors.${lineProblem.kind}`, { n: lineProblem.row + 1, max: 30 }))
      return
    }

    // The technician signature locks the report; the client signs now (name + role required) or later. Check BEFORE anything is
    // created so nothing is left half-done
    if (!techSignatureRef.current?.getPngDataUrl()) {
      toast.error(t('interventions:interventionCreateModal.bothSignaturesAreRequiredBefore'))
      return
    }
    const clientCheck = evaluateClientSignature(clientBlockRef.current?.read())
    if (!clientCheck.ok) {
      toast.error(t(`signature:errors.${clientCheck.problem}`))
      return
    }

    const payload: CreateInterventionPayload = {
      technician: values.technician,
      second_technician: values.second_technician || undefined,
      location: location.name,
      notes: values.notes || undefined,
      date: values.date,
      status: values.status || undefined,
      elevator_items: values.elevator_items.map((item) => ({
        elevator_label: item.elevator_label,
        ...(item.elevator_id ? { elevator_id: item.elevator_id } : {}),
        status: item.status || 'O.K.',
        comment: item.comment || '',
      })),
      findings: buildFindingEntries(values.elevator_items),
      client_request_id: requestIdRef.current,
    }
    if (payload.findings?.length === 0) delete payload.findings
    const resolves = values.elevator_items
      .flatMap((item) => openFaultsFor(item))
      .filter((fault) => resolvedFindingIds.includes(fault.id))
      .map((fault) => ({ finding_id: fault.id, action: 'fixed' as const }))
    if (resolves.length > 0) payload.finding_updates = resolves
    const workLinePayload = toWorkLinePayload(workLines)
    if (workLinePayload.length > 0) payload.work_lines = workLinePayload
    draftRef.current = { payload, label: location.name }

    // No connection: keep the whole entry (form data, compressed photos, both signatures) on this device
    if (isOffline() && canQueueOffline() && !createdId) {
      await saveOnDevice(null, false)
      return
    }

    try {
      let interventionId = createdId
      if (!interventionId) {
        const result = await createIntervention.mutateAsync(payload)
        interventionId = result?.id ?? null
        if (!interventionId) {
          toast.success(t('common:toast.sentSuccessfully'))
          await finish()
          return
        }
        setCreatedId(interventionId)
      }
      await completeReport(interventionId)
    } catch (error) {
      if (isNetworkFailure(error) && canQueueOffline()) {
        await saveOnDevice(createdId, true)
        return
      }
      toast.error(error instanceof Error ? error.message : t('interventions:interventionCreateModal.failedAddIntervention'))
    }
  })

  // Stores the entry in the outbox (resumable: serverId + per-photo done flags) and closes the form.
  async function saveOnDevice(serverId: number | null, afterFailedAttempt: boolean) {
    const draft = draftRef.current
    const techSignature = techSignatureRef.current?.getPngDataUrl() || null
    const client = evaluateClientSignature(clientBlockRef.current?.read())
    if (!draft || !techSignature || !client.ok) {
      toast.error(t('offline:toast.saveFailed'))
      return
    }
    try {
      const { client_request_id: _id, images: _images, ...rest } = draft.payload
      void _id
      void _images
      await enqueueItem({
        id: requestIdRef.current,
        kind: 'intervention',
        payload: rest as unknown as Record<string, unknown>,
        photos: photos.snapshot(),
        signatures: { technician: signatureBlob(techSignature), client: client.signature ? signatureBlob(client.signature) : null, clientSigner: client.signer, language: i18n.language },
        serverId: serverId ?? createdId,
        label: draft.label,
        afterFailedAttempt,
      })
      toast.success(t('offline:toast.saved'))
      await finish()
    } catch (error) {
      console.error('[intervention] could not save on device', error)
      toast.error(t('offline:toast.saveFailed'))
    }
  }

  // After the intervention exists: photos one by one (progress + retry per photo), then signing, which locks the report.
  // Also used by the per-photo "try again" button, so a retry that succeeds finishes the whole flow.
  async function completeReport(interventionId: number) {
    const techSignature = techSignatureRef.current?.getPngDataUrl() || null
    const client = evaluateClientSignature(clientBlockRef.current?.read())
    if (!techSignature || !client.ok) {
      toast.error(t('interventions:interventionCreateModal.bothSignaturesAreRequiredBefore'))
      return
    }
    const upload = await photos.uploadAll(interventionId)
    if (upload.pending > 0) {
      if (upload.network > 0 && canQueueOffline()) {
        await saveOnDevice(interventionId, true)
        return
      }
      toast.error(t('interventions:photos.someFailed'))
      return
    }
    setIsSigning(true)
    try {
      await signReport({ type: 'intervention', id: interventionId, technician: techSignature, client: client.signature, clientSigner: client.signer, language: i18n.language })
      toast.success(t('common:toast.sentSuccessfully'))
      await finish()
    } catch (error) {
      if (isNetworkFailure(error) && canQueueOffline()) {
        await saveOnDevice(interventionId, true)
        return
      }
      toast.error(error instanceof Error ? error.message : t('interventions:interventionCreateModal.failedAddIntervention'))
    } finally {
      setIsSigning(false)
    }
  }

  const retryPhotos = async () => {
    if (!createdId) return
    try {
      await completeReport(createdId)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('interventions:interventionCreateModal.failedAddIntervention'))
    }
  }

  return (
    <Card className="mx-auto w-full max-w-3xl overflow-hidden p-0" data-testid="intervention-form-page">
        <form onSubmit={onSubmit} onChange={scheduleDraft} onInput={scheduleDraft} onClick={scheduleDraft} className="flex flex-col">
          <div className="border-b border-zinc-200 px-4 py-4 sm:px-6">
            <div className="flex items-start gap-2">
              <Button type="button" variant="ghost" size="sm" className="-ml-2 h-11 shrink-0" onClick={onLeave} data-testid="form-back" aria-label={tDrafts('actions.back')}>
                <ArrowLeft className="h-4 w-4" />
                <span className="hidden sm:inline">{tDrafts('actions.back')}</span>
              </Button>
              <div className="min-w-0">
                <h1 className="text-lg font-semibold text-zinc-900">{t('interventions:interventionCreateModal.newIntervention')}</h1>
                <p className="text-sm text-zinc-500">{t('interventions:interventionCreateModal.enterDetailsNewIntervention')}</p>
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
                <span className="font-semibold">{t('common:labels.signed')}</span>
                <span>{t('interventions:interventionCreateModal.interventionLocked')}</span>
              </div>
            ) : null}
            {isSigned ? <div className="absolute inset-0 z-10 bg-white/60" /> : null}
            <FormSection title={t('interventions:interventionCreateModal.techniciansLocation')} description={t('interventions:interventionCreateModal.selectTechniciansLocation')}>
              <FormGrid columns={2}>
                <div className="space-y-2">
                  <FormLabel htmlFor="int-tech">{t('interventions:interventionCreateModal.technicianAuto')}</FormLabel>
                  <Input id="int-tech" readOnly {...register('technician')} />
                </div>
                <div className="space-y-2">
                  <FormLabel htmlFor="int-second">{t('interventions:interventionCreateModal.secondTechnicianOptional')}</FormLabel>
                  <Input id="int-second" list="int-technicians" {...register('second_technician')} />
                  <datalist id="int-technicians">
                    {(users ?? []).map((user) => (
                      <option key={user.id} value={user.username} />
                    ))}
                  </datalist>
                </div>
                <div className="space-y-2 md:col-span-2">
                  <FormLabel htmlFor="int-location">{t('common:labels.location')}</FormLabel>
                  <Input
                    id="int-location"
                    autoComplete="off"
                    {...register('location', {
                      required: t('common:validation.selectLocation'),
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
                          onClick={() => handleLocationSelect(location.name)}
                        >
                          <strong>{location.name}</strong>
                          <div className="text-xs text-zinc-500">{location.address}</div>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <FormError>{errors.location?.message}</FormError>
                </div>
              </FormGrid>
            </FormSection>

          <FormSection title={t('common:labels.description')} description={t('interventions:interventionCreateModal.descriptionComment')}>
            <textarea
              id="int-notes"
              rows={4}
              {...register('notes')}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
            />
          </FormSection>

          <FormSection title={t('common:labels.elevators', { context: unitsCtx })} description={t('interventions:interventionCreateModal.statusPerElevator', { context: unitsCtx })}>
            {(elevators ?? []).length === 0 ? (
              <div className="text-sm text-zinc-500">{t('common:empty.noElevatorsForLocation', { context: unitsCtx })}</div>
            ) : (
              <div className="space-y-3">
                {fields.map((field, index) => (
                  <div key={field.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 p-3">
                    <span className="text-sm font-semibold text-zinc-700">{field.elevator_label}</span>
                    <UnitTypeBadge unit={unitOf(field.elevator_id)} />
                    <select
                      {...register(`elevator_items.${index}.status` as const)}
                      className="w-full min-w-0 max-w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
                    >
                      {statusOptions.map((option) => (
                        <option key={option} value={option}>
                          {rmsStatusLabel(t, option, unitOf(field.elevator_id))}
                        </option>
                      ))}
                    </select>
                    <Input
                      placeholder={t('common:labels.commentOptional')}
                      {...register(`elevator_items.${index}.comment` as const)}
                      className="flex-1 min-w-[220px]"
                    />
                    <div className="w-full basis-full">
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11 w-full sm:w-auto"
                        onClick={() => prefillFromLast(field.elevator_label, index)}
                        disabled={Boolean(prefillingLabel) || isSigned || Boolean(createdId)}
                        data-testid="prefill-intervention"
                      >
                        {t('interventions:interventionCreateModal.prefill.button')}
                      </Button>
                      <p className="mt-1 text-xs text-zinc-500">{t('interventions:interventionCreateModal.prefill.hint', { context: unitCtx(unitOf(field.elevator_id)) })}</p>
                    </div>
                    <WarrantyNotice warranties={warrantiesFor(field.elevator_label)} elevatorLabel={field.elevator_label} unit={unitOf(field.elevator_id)} />
                    <ResolveFaultsChecklist
                      idPrefix={`int-open-${index}`}
                      elevatorLabel={field.elevator_label}
                      faults={openFaultsFor(field)}
                      resolveIds={resolvedFindingIds}
                      onToggle={(id, checked) =>
                        setResolvedFindingIds((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((value) => value !== id)))
                      }
                    />
                    {isRepairStatus(watchedItems?.[index]?.status) ? (
                      <FindingFields
                        idPrefix={`int-finding-${index}`}
                        openFaults={openFaultsFor(field)}
                        elevatorLabel={field.elevator_label}
                        status={watchedItems[index].status}
                        values={watchedItems[index]}
                        showError={showFindingErrors}
                        onChange={(patch) => {
                          for (const [key, value] of Object.entries(patch)) {
                            setValue(`elevator_items.${index}.${key}` as `elevator_items.${number}.finding_description`, value as string, { shouldDirty: true })
                          }
                        }}
                      />
                    ) : null}
                  </div>
                ))}
                {hiddenElevators.length > 0 ? (
                  <Button type="button" variant="outline" className="h-11 w-full" onClick={addOtherElevators}>
                    {t('interventions:interventionCreateModal.addOtherElevators', { n: hiddenElevators.length, context: unitsCtx })}
                  </Button>
                ) : null}
              </div>
            )}
          </FormSection>

          <WorkLinesField rows={workLines} onChange={setWorkLines} disabled={isSigned || Boolean(createdId)} idPrefix="int-wl" />

          <FormSection title={t('common:labels.images')} description={t('interventions:interventionCreateModal.attachImagesOptional')}>
            <PhotoPicker queue={photos} disabled={isSigned || isSigning || createIntervention.isPending} onRetry={retryPhotos} />
          </FormSection>

            <FormSection title={t('interventions:interventionCreateModal.dateStatus')} description={t('interventions:interventionCreateModal.interventionDateStatus')}>
              <FormGrid columns={2}>
                <div className="space-y-2">
                  <FormLabel htmlFor="int-date">{t('common:labels.date')}</FormLabel>
                  <Input id="int-date" type="date" {...register('date')} />
                </div>
              <div className="space-y-2">
                <FormLabel htmlFor="int-status">{t('common:labels.status')}</FormLabel>
                <select
                  id="int-status"
                  {...register('status')}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
                >
                  {statusOptions.map((option) => (
                    <option key={option} value={option}>
                      {rmsStatusLabel(t, option)}
                    </option>
                  ))}
                </select>
              </div>
              </FormGrid>
            </FormSection>

            <FormSection title={t('common:labels.signatures')} description={t('interventions:interventionCreateModal.technicianClientSignaturesBeforeLocking')}>
              <div className="grid gap-4 md:grid-cols-2">
                <SignaturePad ref={techSignatureRef} label={t('common:labels.signatureTechnician')} disabled={isSigned} onChange={() => scheduleDraft()} />
                <ClientSignatureBlock ref={clientBlockRef} idPrefix="int" disabled={isSigned} onChange={scheduleDraft} />
              </div>
            </FormSection>

          </div>

          <div className="sticky bottom-0 z-20 border-t border-zinc-200 bg-white px-4 py-3 sm:px-6">
            <FormActions>
              <Button type="button" variant="ghost" className="h-11" onClick={onLeave} data-testid="form-leave">
                {tDrafts('actions.back')}
              </Button>
              <Button type="submit" disabled={createIntervention.isPending || isSigning || isSigned || photos.items.some((item) => item.status === 'processing' || item.status === 'uploading')}>
                {isSigning ? t('common:states.signing') : createIntervention.isPending ? t('common:states.saving') : t('interventions:interventionCreateModal.signLock')}
              </Button>
            </FormActions>
          </div>
        </form>
    </Card>
  )
}

export default InterventionForm
