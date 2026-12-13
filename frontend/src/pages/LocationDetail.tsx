import { useCallback, useMemo, useState } from 'react'
import { AlertTriangle, ArrowLeft, CheckCircle2, ClipboardList, Link2, MapPin, MoreHorizontal, Pencil, Plus, QrCode, ShieldCheck, Wrench } from 'lucide-react'
import { Link, useLocation as useRouterLocation, useNavigate, useParams } from 'react-router-dom'
import { toast } from 'sonner'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu'
import { CardSkeleton } from '../components/ui/skeletons'
import InterventionPhotosDialog from '../components/interventions/InterventionPhotosDialog'
import { interventionNewPath, rmsNewPath } from '../lib/drafts/draftPaths'
import LocationTypeBadge from '../components/locations/LocationTypeBadge'
import AssigneeBadge from '../components/assignments/AssigneeBadge'
import { addressLines } from '../lib/locationAddress'
import ProfileTabs from '../components/locations/profile/ProfileTabs'
import OverviewPanel from '../components/locations/profile/OverviewPanel'
import ElevatorsPanel from '../components/locations/profile/ElevatorsPanel'
import FaultsPanel from '../components/locations/profile/FaultsPanel'
import HistoryPanel from '../components/locations/profile/HistoryPanel'
import InfoPanel from '../components/locations/profile/InfoPanel'
import WarrantiesPanel from '../components/warranties/WarrantiesPanel'
import FeatureGate from '../components/billing/FeatureGate'
import { ElevatorFormDialog, EditLocationDialog } from '../components/locations/profile/ProfileDialogs'
import { RmsStatusBadge } from '../components/locations/profile/ProfileParts'
import {
  SEVERITY_CHIP,
  TAB_IDS,
  emptyElevatorForm,
  tabButtonId,
  tabPanelId,
  type ElevatorFormValues,
  type LocationFormValues,
  buildMonthlyRows,
  nextRmsDue,
  worstSeverity,
  type ElevatorRow,
  type TabId,
} from '../components/locations/profile/profileUtils'
import useAuthStore from '../store/authStore'
import { ApiError, createLocationElevator, deleteElevator, updateElevator, updateLocation } from '../services/api'
import { ESCALATOR_CTX, setCtx, unitCtx, unitTypeOf, type UnitType } from '../lib/units'
import useBillingCurrent from '../hooks/queries/useBillingCurrent'
import useLocation from '../hooks/queries/useLocation'
import useLocationActiveStatus from '../hooks/queries/useLocationActiveStatus'
import useLocationElevators from '../hooks/queries/useLocationElevators'
import { useFindings } from '../hooks/queries/useFindings'
import { useWarranties } from '../hooks/queries/useWarranties'
import useLocationInterventions from '../hooks/queries/useLocationInterventions'
import useLocationLatestRms from '../hooks/queries/useLocationLatestRms'
import useLocationRmsList from '../hooks/queries/useLocationRmsList'
import useLocationRmsVisits from '../hooks/queries/useLocationRmsVisits'
import { useFindingsRole } from '../lib/findings'

const chipBase = 'inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400'


function LocationDetailPage() {
  const { t } = useTranslation()
  const { id } = useParams()
  const locationId = Number(id)
  const validId = Number.isNaN(locationId) ? undefined : locationId
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const routerLocation = useRouterLocation()
  const isAdmin = useAuthStore((state) => state.isAdmin())
  const canWrite = useFindingsRole() !== 'viewer'

  const [photosForIntervention, setPhotosForIntervention] = useState<number | null>(null)
  const [isEditLocationOpen, setIsEditLocationOpen] = useState(false)
  const [addUnitType, setAddUnitType] = useState<UnitType | null>(null) // which kind of unit the add dialog creates (null = closed)
  const [elevatorToEdit, setElevatorToEdit] = useState<ElevatorRow | null>(null)

  // The active tab lives in the URL hash (#faults, ...) so deep links and the back button keep it; no/unknown hash = overview.
  const hash = routerLocation.hash.replace('#', '')
  const activeTab: TabId = (TAB_IDS as readonly string[]).includes(hash) ? (hash as TabId) : 'overview'
  const setTab = useCallback(
    (tab: TabId) => navigate({ hash: tab === 'overview' ? '' : `#${tab}` }, { replace: true }),
    [navigate]
  )

  const { data: location, isLoading: loading, error } = useLocation(validId)
  const { data: activeStatus } = useLocationActiveStatus(validId)
  const { data: elevators, isLoading: elevatorsLoading } = useLocationElevators(validId)
  const { data: openFindings } = useFindings({ location_id: locationId, state: 'open', limit: 200 }, !Number.isNaN(locationId))
  const { data: latestRms } = useLocationLatestRms(validId)
  const { data: monthlyVisits } = useLocationRmsVisits(validId)
  const { data: rmsList } = useLocationRmsList(validId)
  const { data: interventions } = useLocationInterventions(validId)
  const { data: warrantyData, isLoading: warrantiesLoading } = useWarranties({ location_id: locationId }, !Number.isNaN(locationId))

  const updateLocationMutation = useMutation({
    mutationFn: (payload: Parameters<typeof updateLocation>[1]) => updateLocation(locationId, payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['location', locationId] }),
  })
  const billingQuery = useBillingCurrent()
  const elevatorUsage = billingQuery.data?.usage
  const elevatorLimitReached =
    elevatorUsage && !elevatorUsage.elevator_unlimited && elevatorUsage.elevator_limit !== null && !elevatorUsage.can_add_elevator
      ? { limit: elevatorUsage.elevator_limit, used: elevatorUsage.elevators_used }
      : null
  const createElevatorMutation = useMutation({
    mutationFn: (payload: Parameters<typeof createLocationElevator>[1]) => createLocationElevator(locationId, payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['location-elevators', locationId] }),
  })
  const updateElevatorMutation = useMutation({
    mutationFn: (payload: { id: number; data: Parameters<typeof updateElevator>[1] }) => updateElevator(payload.id, payload.data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['location-elevators', locationId] }),
  })
  const deleteElevatorMutation = useMutation({
    mutationFn: (elevatorId: number) => deleteElevator(elevatorId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['billing', 'current'] })
      return queryClient.invalidateQueries({ queryKey: ['location-elevators', locationId] })
    },
  })

  const elevatorList = useMemo(() => elevators ?? [], [elevators])
  const unitsCtx = setCtx(elevatorList) // 'mixed' as soon as the location has an escalator (generic "units" wording), else undefined (unchanged)
  const faults = useMemo(() => openFindings?.items ?? [], [openFindings])
  const warranties = useMemo(() => warrantyData?.items ?? [], [warrantyData])
  const warrantyExpiring = warranties.filter((w) => w.state === 'expiring_soon').length
  const warrantyCounts = useMemo(() => {
    const map = new Map<number, { total: number; expiring: number }>()
    for (const w of warranties) {
      if (w.state === 'expired') continue
      const entry = map.get(w.elevator_id) ?? { total: 0, expiring: 0 }
      entry.total += 1
      if (w.state === 'expiring_soon') entry.expiring += 1
      map.set(w.elevator_id, entry)
    }
    return map
  }, [warranties])
  const highlightWarrantyId = Number(new URLSearchParams(routerLocation.search).get('warranty')) || null
  const monthlyRows = useMemo(() => buildMonthlyRows(monthlyVisits ?? [], location?.rms_frequency ?? 1), [monthlyVisits, location?.rms_frequency])
  const sortedRms = useMemo(
    () => [...(rmsList ?? [])].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()),
    [rmsList]
  )
  const lastStatusByLabel = useMemo(() => new Map((latestRms?.items ?? []).map((item) => [item.elevator_label, item.status])), [latestRms])

  const editLocationInitial = useMemo<LocationFormValues>(
    () => ({
      name: location?.name ?? '',
      address: location?.address ?? '',
      location_type: location?.location_type === 'company' ? 'company' : 'residential',
      postal_code: location?.postal_code ?? '',
      city: location?.city ?? '',
      contact_person: location?.contact_person ?? '',
      contact_phone: location?.contact_phone ?? '',
      upravitelj: location?.upravitelj ?? '',
      kljuc_strojarnice: location?.kljuc_strojarnice ?? '',
      notes: location?.notes ?? '',
      rms_frequency: location?.rms_frequency ?? 1,
    }),
    [location]
  )
  const editElevatorInitial = useMemo<ElevatorFormValues>(
    () =>
      elevatorToEdit
        ? {
            label: elevatorToEdit.label ?? '',
            serial_number: elevatorToEdit.serial_number ?? '',
            control_group_type: elevatorToEdit.control_group_type ?? '',
            cabin_door_type: elevatorToEdit.cabin_door_type ?? '',
            lock_type: elevatorToEdit.lock_type ?? '',
            machine_room_key: elevatorToEdit.machine_room_key ?? '',
            comment: elevatorToEdit.comment ?? '',
          }
        : emptyElevatorForm,
    [elevatorToEdit]
  )

  if (loading) {
    return (
      <div className="space-y-4" data-testid="location-loading" aria-label={t('locations:locationDetail.loadingLocation')}>
        <CardSkeleton rows={1} />
        <CardSkeleton rows={3} />
      </div>
    )
  }

  if (error || !location) {
    return (
      <Card className="mx-auto w-full max-w-lg rounded-xl border border-zinc-200 p-6 text-center shadow-sm">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-zinc-100 text-zinc-500">
          <MapPin className="h-5 w-5" />
        </div>
        <h2 className="mt-4 text-lg font-semibold text-zinc-900">{t('common:states.error')}</h2>
        <p className="mt-2 text-sm text-zinc-500">{t('locations:locationDetail.weCanTLoadLocation')}</p>
        <Link to="/dashboard/locations" className="mt-4 inline-flex min-h-11 items-center justify-center gap-1.5 text-sm font-medium text-zinc-700 hover:text-zinc-900">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t('locations:locationDetail.backToLocations')}
        </Link>
      </Card>
    )
  }

  const worst = worstSeverity(faults)
  const currentMonth = monthlyRows[0]
  const nextDue = nextRmsDue(monthlyRows, location.rms_frequency ?? 1)

  const tabs = [
    { id: 'overview' as const, label: t('locations:locationDetail.tabs.overview') },
    { id: 'elevators' as const, label: t('locations:locationDetail.tabs.elevators', { context: unitsCtx }), count: elevatorList.length },
    { id: 'faults' as const, label: t('locations:locationDetail.tabs.faults'), count: faults.length },
    { id: 'warranties' as const, label: t('locations:locationDetail.tabs.warranties'), count: warranties.length },
    { id: 'history' as const, label: t('locations:locationDetail.tabs.history') },
    { id: 'info' as const, label: t('locations:locationDetail.tabs.info') },
  ]

  const rmsChip =
    currentMonth?.status === 'done'
      ? { text: t('locations:locationDetail.chips.rmsDone'), cls: 'border-emerald-200 bg-emerald-50 text-emerald-700', icon: CheckCircle2 }
      : currentMonth?.status === 'late'
        ? { text: t('locations:locationDetail.chips.rmsLate'), cls: 'border-amber-200 bg-amber-50 text-amber-700', icon: AlertTriangle }
        : currentMonth?.status === 'missing'
          ? { text: t('locations:locationDetail.chips.rmsMissing'), cls: 'border-rose-200 bg-rose-50 text-rose-700', icon: AlertTriangle }
          : { text: t('locations:locationDetail.chips.rmsNotDue'), cls: 'border-zinc-200 bg-zinc-50 text-zinc-700', icon: ClipboardList }
  const RmsIcon = rmsChip.icon

  const confirmDelete = (elevator: ElevatorRow) => {
    if (!window.confirm(t('locations:locationDetail.deleteElevator', { context: unitCtx(elevator) }))) return
    deleteElevatorMutation.mutate(elevator.id)
  }

  return (
    <div className="space-y-4">
      <Link to="/dashboard/locations" className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-zinc-600 hover:text-zinc-900" data-testid="back-to-locations">
        <ArrowLeft className="h-4 w-4" aria-hidden />
        {t('locations:locationDetail.backToLocations')}
      </Link>

      <header className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm sm:p-5" data-testid="location-header">
        <h1 className="break-words text-xl font-semibold text-zinc-900 sm:text-2xl">{location.name}</h1>
        <div className="mt-1.5">
          <LocationTypeBadge location={location} />
        </div>
        {addressLines(location).length ? (
          <p className="mt-1.5 flex items-start gap-1.5 text-sm text-zinc-500" data-testid="location-header-address">
            <MapPin className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">
              {addressLines(location).map((line, index) => (
                <span key={index} className="block">{line}</span>
              ))}
            </span>
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="location-chips">
          {location.assignee ? (
            <button type="button" onClick={() => setTab('info')} data-testid="chip-assignee" className="inline-flex min-h-9 items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400">
              <AssigneeBadge assignee={location.assignee} mine={Boolean(location.assigned_to_me)} className="py-1" />
            </button>
          ) : null}
          {activeStatus?.status ? (
            <span className="inline-flex min-h-9 items-center" data-testid="chip-status">
              <RmsStatusBadge status={activeStatus.status} t={t} />
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => setTab('faults')}
            data-testid="chip-faults"
            data-severity={worst ?? 'none'}
            className={`${chipBase} ${worst ? SEVERITY_CHIP[worst] : 'border-emerald-200 bg-emerald-50 text-emerald-700'}`}
          >
            {worst ? <AlertTriangle className="h-3.5 w-3.5" aria-hidden /> : <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />}
            {faults.length > 0 ? t('locations:locationDetail.chips.openFaults', { count: faults.length }) : t('locations:locationDetail.chips.noOpenFaults')}
          </button>
          <button type="button" onClick={() => setTab('history')} data-testid="chip-rms" data-status={currentMonth?.status} className={`${chipBase} ${rmsChip.cls}`}>
            <RmsIcon className="h-3.5 w-3.5" aria-hidden />
            {rmsChip.text}
          </button>
          {warranties.length > 0 ? (
            <button
              type="button"
              onClick={() => setTab('warranties')}
              data-testid="chip-warranties"
              data-expiring={warrantyExpiring}
              className={`${chipBase} ${warrantyExpiring > 0 ? 'border-amber-200 bg-amber-50 text-amber-700' : 'border-zinc-200 bg-zinc-50 text-zinc-700'}`}
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
              {t('locations:locationDetail.chips.warranties', { count: warranties.length })}
            </button>
          ) : null}
          <button type="button" onClick={() => setTab('elevators')} data-testid="chip-elevators" className={`${chipBase} border-zinc-200 bg-zinc-50 text-zinc-700`}>
            <Wrench className="h-3.5 w-3.5" aria-hidden />
            {t('locations:locationDetail.chips.elevators', { count: elevatorList.length, context: unitsCtx })}
          </button>
        </div>

        {canWrite || isAdmin ? (
          <div className="mt-4 flex flex-wrap items-center gap-2" data-testid="location-actions">
            {canWrite ? (
              <>
                <Button className="h-12 min-w-[9rem] flex-1 sm:h-11 sm:flex-none" onClick={() => navigate(rmsNewPath({ locationId }))} data-testid="action-new-rms">
                  <ClipboardList className="h-4 w-4" />
                  {t('locations:locationDetail.actions.newRms')}
                </Button>
                <Button
                  className="h-12 min-w-[9rem] flex-1 sm:h-11 sm:flex-none"
                  onClick={() => navigate(interventionNewPath({ locationId }))}
                  data-testid="action-new-intervention"
                >
                  <Wrench className="h-4 w-4" />
                  {t('locations:locationDetail.actions.newIntervention')}
                </Button>
              </>
            ) : null}
            {isAdmin ? (
              <>
                <Button variant="outline" className="h-11 flex-1 sm:flex-none" onClick={() => navigate(`/dashboard/qr-labels?location=${locationId}`)}>
                  <QrCode className="h-4 w-4" />
                  {t('locations:qr.action.qrLabels')}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" className="h-11 w-11 shrink-0 p-0" aria-label={t('locations:locationDetail.actions.more')} data-testid="location-more">
                      <MoreHorizontal className="h-5 w-5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem className="min-h-11 gap-2" onSelect={() => setIsEditLocationOpen(true)}>
                      <Pencil className="h-4 w-4" />
                      {t('locations:locationDetail.editLocation')}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="min-h-11 gap-2" onSelect={() => setAddUnitType('elevator')} data-testid="menu-add-elevator">
                      <Plus className="h-4 w-4" />
                      {t('locations:locationDetail.addElevator')}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="min-h-11 gap-2" onSelect={() => setAddUnitType('escalator')} data-testid="menu-add-escalator">
                      <Plus className="h-4 w-4" />
                      {t('locations:locationDetail.addElevator', { context: ESCALATOR_CTX })}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="min-h-11 gap-2" onSelect={() => setTab('info')}>
                      <Link2 className="h-4 w-4" />
                      {t('locations:locationDetail.actions.shareLink')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : null}
          </div>
        ) : null}
      </header>

      <ProfileTabs tabs={tabs} active={activeTab} onChange={setTab} label={t('locations:locationDetail.tabsLabel')} />

      <div role="tabpanel" id={tabPanelId(activeTab)} aria-labelledby={tabButtonId(activeTab)} tabIndex={0} data-testid={`location-panel-${activeTab}`} className="focus-visible:outline-none">
        {activeTab === 'overview' ? (
          <OverviewPanel
            location={location}
            faults={faults}
            currentMonth={currentMonth}
            nextDue={nextDue}
            lastRms={sortedRms[0]}
            interventions={interventions ?? []}
            onTab={setTab}
          />
        ) : null}
        {activeTab === 'elevators' ? (
          <ElevatorsPanel
            elevators={elevatorList}
            loading={elevatorsLoading}
            faults={faults}
            warrantyCounts={warrantyCounts}
            onOpenWarranties={() => setTab('warranties')}
            lastStatusByLabel={lastStatusByLabel}
            isAdmin={isAdmin}
            canWrite={canWrite}
            onNewRms={(elevatorId) => navigate(rmsNewPath({ locationId, elevatorId }))}
            onNewIntervention={(elevatorId) => navigate(interventionNewPath({ locationId, elevatorId }))}
            onAdd={setAddUnitType}
            onEdit={setElevatorToEdit}
            onDelete={confirmDelete}
            onQrLabel={(elevator) => navigate(`/dashboard/qr-labels?location=${locationId}&elevator=${elevator.id}`)}
            onOpenFaults={() => setTab('faults')}
          />
        ) : null}
        {activeTab === 'faults' ? <FaultsPanel locationId={locationId} elevators={elevatorList} faults={faults} /> : null}
        {activeTab === 'warranties' ? (
          <FeatureGate feature="warranties">
          <WarrantiesPanel
            locationId={locationId}
            elevators={elevatorList}
            warranties={warranties}
            loading={warrantiesLoading}
            isAdmin={isAdmin}
            highlightId={highlightWarrantyId}
          />
          </FeatureGate>
        ) : null}
        {activeTab === 'history' ? (
          <HistoryPanel monthlyRows={monthlyRows} rmsList={sortedRms} interventions={interventions ?? []} onPhotos={setPhotosForIntervention} />
        ) : null}
        {activeTab === 'info' ? <InfoPanel location={location} locationId={locationId} isAdmin={isAdmin} onEdit={() => setIsEditLocationOpen(true)} /> : null}
      </div>

      {isAdmin ? (
        <>
          <EditLocationDialog
            open={isEditLocationOpen}
            onOpenChange={setIsEditLocationOpen}
            initial={editLocationInitial}
            pending={updateLocationMutation.isPending}
            onSubmit={async (values) => {
              try {
                await updateLocationMutation.mutateAsync({
                  name: values.name,
                  address: values.address,
                  location_type: values.location_type === 'company' ? 'company' : 'residential',
                  postal_code: values.postal_code.trim() || null,
                  city: values.city.trim() || null,
                  contact_person: values.contact_person || null,
                  contact_phone: values.contact_phone || null,
                  upravitelj: values.upravitelj || null,
                  kljuc_strojarnice: values.kljuc_strojarnice || null,
                  notes: values.notes || null,
                  rms_frequency: Number(values.rms_frequency) || 1,
                })
                toast.success(t('locations:locationDetail.locationUpdated'))
                setIsEditLocationOpen(false)
              } catch (err) {
                toast.error(err instanceof Error ? err.message : t('locations:locationDetail.failedSaveLocation'))
              }
            }}
          />
          <ElevatorFormDialog
            mode="add"
            unitType={addUnitType ?? 'elevator'}
            open={addUnitType !== null}
            onOpenChange={(open) => {
              if (!open) setAddUnitType(null)
            }}
            initial={emptyElevatorForm}
            pending={createElevatorMutation.isPending}
            limitReached={elevatorLimitReached}
            onSubmit={async (values) => {
              try {
                const unit = addUnitType ?? 'elevator'
                await createElevatorMutation.mutateAsync({ ...values, unit_type: unit })
                toast.success(t('locations:locationDetail.elevatorAdded', { context: unit === 'escalator' ? ESCALATOR_CTX : undefined }))
                void queryClient.invalidateQueries({ queryKey: ['billing', 'current'] })
                setAddUnitType(null)
              } catch (err) {
                // plan limit hit (e.g. someone else added elevators meanwhile): refresh usage so the dialog switches to the upgrade message
                if (err instanceof ApiError && err.code === 'elevator_limit_reached') {
                  void queryClient.invalidateQueries({ queryKey: ['billing', 'current'] })
                }
                toast.error(err instanceof Error ? err.message : t('locations:locationDetail.failedAddElevator', { context: addUnitType === 'escalator' ? ESCALATOR_CTX : undefined }))
              }
            }}
          />
          <ElevatorFormDialog
            mode="edit"
            open={elevatorToEdit !== null}
            onOpenChange={(open) => {
              if (!open) setElevatorToEdit(null)
            }}
            initial={editElevatorInitial}
            elevatorId={elevatorToEdit?.id}
            unitType={unitTypeOf(elevatorToEdit)}
            pending={updateElevatorMutation.isPending}
            onSubmit={async (values) => {
              if (!elevatorToEdit) return
              try {
                await updateElevatorMutation.mutateAsync({ id: elevatorToEdit.id, data: { ...values } })
                toast.success(t('locations:locationDetail.elevatorUpdated', { context: unitCtx(elevatorToEdit) }))
                setElevatorToEdit(null)
              } catch (err) {
                toast.error(err instanceof Error ? err.message : t('locations:locationDetail.failedUpdateElevator', { context: unitCtx(elevatorToEdit) }))
              }
            }}
          />
        </>
      ) : null}

      <InterventionPhotosDialog interventionId={photosForIntervention} locationName={location?.name} onClose={() => setPhotosForIntervention(null)} />
    </div>
  )
}

export default LocationDetailPage
