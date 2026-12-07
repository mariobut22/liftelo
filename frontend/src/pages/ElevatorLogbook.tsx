import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  AlertTriangle, ArrowLeft, BookOpen, CalendarClock, CheckCircle2, ClipboardList, Download, Flame, HelpCircle, Plus, ShieldCheck, Wrench, XCircle,
} from 'lucide-react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import EmptyState from '../components/ui/empty-state'
import { CardSkeleton, ListSkeleton } from '../components/ui/skeletons'
import { FindingHistory, InterventionHistory, RmsHistory, WarrantyHistory, WorkOrderHistory } from '../components/logbook/HistoryLists'
import RecordFormDialog from '../components/logbook/RecordFormDialog'
import RecordList from '../components/logbook/RecordList'
import RecordStateBadge from '../components/logbook/RecordStateBadge'
import { useElevatorLogbook, useInvalidateElevatorRecords } from '../hooks/queries/useElevatorLogbook'
import usePersistedListState, { useSavedListState } from '../hooks/usePersistedListState'
import { RECORD_TYPES, TECHNICIAN_TYPES, recordName } from '../lib/elevatorRecords'
import { pdfUrl } from '../lib/pdf'
import { unitCtx } from '../lib/units'
import { UnitTypeBadge } from '../components/units/UnitTypeBadge'
import { cn } from '../lib/utils'
import { formatYmd } from '../lib/warranties'
import { rmsLabel } from '../lib/rmsLabel'
import { ApiError, voidElevatorRecord, type ElevatorRecord, type ElevatorRecordType } from '../services/api'
import useAuthStore from '../store/authStore'

const RECORD_TABS = ['inspections', 'fire_extinguishers', 'replaced_parts', 'other'] as const
const HISTORY_TABS = ['rms', 'interventions', 'findings', 'work_orders', 'warranties'] as const
const TABS = [...RECORD_TABS, ...HISTORY_TABS] as const
type TabId = (typeof TABS)[number]

const TAB_PRESET: Record<(typeof RECORD_TABS)[number], ElevatorRecordType> = {
  inspections: 'annual_inspection',
  fire_extinguishers: 'fire_extinguisher',
  replaced_parts: 'replaced_part',
  other: 'other',
}
const TYPE_TAB: Record<ElevatorRecordType, TabId> = {
  annual_inspection: 'inspections',
  extraordinary_inspection: 'inspections',
  fire_extinguisher: 'fire_extinguishers',
  replaced_part: 'replaced_parts',
  other: 'other',
}

const BANNER = {
  ok: { icon: CheckCircle2, tone: 'border-emerald-200 bg-emerald-50 text-emerald-800' },
  expiring: { icon: AlertTriangle, tone: 'border-amber-200 bg-amber-50 text-amber-900' },
  expired: { icon: XCircle, tone: 'border-rose-200 bg-rose-50 text-rose-800' },
  none: { icon: HelpCircle, tone: 'border-zinc-200 bg-zinc-50 text-zinc-700' },
} as const

const RMS_TONE = {
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  due_soon: 'border-amber-200 bg-amber-50 text-amber-800',
  overdue: 'border-rose-200 bg-rose-50 text-rose-700',
} as const

const chipClass = 'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium'

interface LogbookListState {
  tab: TabId
  showSuperseded: boolean
}

/** One "next deadline" card; it is a button that opens the matching section below. */
function DeadlineCard({ icon: Icon, title, onOpen, testId, children, tone }: { icon: typeof Wrench; title: string; onOpen: () => void; testId: string; children: React.ReactNode; tone?: string }) {
  const { t } = useTranslation('logbook')
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid={testId}
      aria-label={`${title}. ${t('deadlines.open')}`}
      className="flex min-h-11 w-full min-w-0 items-start gap-3 rounded-xl border border-zinc-200 bg-white p-3 text-left shadow-sm transition-colors hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
    >
      <span className={cn('mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full', tone ?? 'bg-zinc-100 text-zinc-600')} aria-hidden="true">
        <Icon className="h-5 w-5" />
      </span>
      <span className="min-w-0 flex-1 space-y-1">
        <span className="block text-xs font-semibold text-zinc-500">{title}</span>
        {children}
      </span>
    </button>
  )
}

/** Service logbook of one elevator (/dashboard/elevators/:id/logbook): deadlines at a glance, records, history, PDF export. */
function ElevatorLogbookPage() {
  const { t, i18n } = useTranslation('logbook')
  const { id } = useParams()
  const elevatorId = Number(id)
  const validId = Number.isInteger(elevatorId) && elevatorId > 0
  const [params] = useSearchParams()
  const userId = useAuthStore((state) => state.user?.id)
  const invalidate = useInvalidateElevatorRecords()
  const saved = useSavedListState<LogbookListState>('logbook', ['tab'])
  // chosen tab; null = not chosen yet (a ?record= deep link then opens the section that holds the record)
  const [tabChoice, setTab] = useState<TabId | null>(() => {
    const fromUrl = params.get('tab') as TabId | null
    if (fromUrl && TABS.includes(fromUrl)) return fromUrl
    if (params.get('record')) return null
    return TABS.includes(saved.tab as TabId) ? (saved.tab as TabId) : 'inspections'
  })
  const [showSuperseded, setShowSuperseded] = useState<boolean>(() => saved.showSuperseded === true)
  const [limit, setLimit] = useState<number | undefined>(undefined)
  const [showRemoved, setShowRemoved] = useState(false)
  const [dialog, setDialog] = useState<{ preset?: ElevatorRecordType } | null>(null)
  const { data, isLoading, error, refetch } = useElevatorLogbook(validId ? elevatorId : null, { limit, includeVoided: showRemoved })
  const panelRef = useRef<HTMLDivElement | null>(null)

  const highlightId = Number(params.get('record')) || null
  const highlightTab = useMemo(() => {
    if (!highlightId || !data) return null
    const record = [...data.sections.inspections.items, ...data.sections.fire_extinguishers.items, ...data.sections.replaced_parts.items, ...data.sections.other.items].find((r) => r.id === highlightId)
    return record ? TYPE_TAB[record.record_type] : null
  }, [highlightId, data])
  const tab: TabId = tabChoice ?? highlightTab ?? 'inspections'

  usePersistedListState<LogbookListState>({ page: 'logbook', current: { tab, showSuperseded }, defaults: { tab: 'inspections', showSuperseded: false } })

  const role = data?.role ?? null
  const isAdmin = role === 'admin'
  const allowedTypes = isAdmin ? RECORD_TYPES : role === 'technician' ? TECHNICIAN_TYPES : []
  const canAdd = Boolean(data?.records_available) && allowedTypes.length > 0
  const canVoid = (record: ElevatorRecord) => isAdmin || (role === 'technician' && record.record_type === 'replaced_part' && record.created_by === userId)

  const onRemove = async (record: ElevatorRecord) => {
    if (!window.confirm(t('actions.removeConfirm'))) return
    try {
      await voidElevatorRecord(record.id)
      await invalidate()
      toast.success(t('form.removed'))
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('form.saveFailed'))
    }
  }

  const selectTab = (next: TabId) => {
    setTab(next)
    window.setTimeout(() => panelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 0)
  }

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const move = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!move && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : (index + move + TABS.length) % TABS.length
    setTab(TABS[next])
    document.getElementById(`logbook-tab-${TABS[next]}`)?.focus()
  }

  const onPdfClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      event.preventDefault()
      toast.error(t('actions.pdfOffline'))
    }
  }

  if (!validId) {
    return <EmptyState icon={BookOpen} title={t('page.notFound')} action={<Link to="/dashboard/locations" className="text-sm font-medium text-zinc-700 underline">{t('links.logbook')}</Link>} testId="logbook-notfound" />
  }

  if (isLoading) {
    return (
      <div className="space-y-4" data-testid="logbook-loading">
        <CardSkeleton rows={3} />
        <ListSkeleton rows={3} />
      </div>
    )
  }

  if (error || !data) {
    const notFound = error instanceof ApiError && error.status === 404
    return (
      <div className="space-y-4" data-testid="logbook-error">
        <EmptyState
          icon={BookOpen}
          title={notFound ? t('page.notFound') : t('page.loadFailed')}
          action={
            notFound ? (
              <Link to="/dashboard/locations" className="inline-flex min-h-11 items-center text-sm font-medium text-zinc-700 underline">{t('links.logbook')}</Link>
            ) : (
              <Button type="button" variant="secondary" className="min-h-11" onClick={() => void refetch()} data-testid="logbook-retry">{t('page.retry')}</Button>
            )
          }
        />
      </div>
    )
  }

  const lb = data
  {
    const unitContext = unitCtx(lb.elevator) // escalator wording ("Escalator service logbook", "this escalator"); elevators unchanged
    const s = lb.summary
    const sec = lb.sections
    const banner = BANNER[s.overall_state]
    const BannerIcon = banner.icon
    const what = s.next_expiry ? recordName(t, s.next_expiry) : ''
    const counts: Record<TabId, number> = {
      inspections: sec.inspections.total,
      fire_extinguishers: sec.fire_extinguishers.total,
      replaced_parts: sec.replaced_parts.total,
      other: sec.other.total,
      rms: sec.rms.total,
      interventions: sec.interventions.total,
      findings: sec.findings.total,
      work_orders: sec.work_orders.total,
      warranties: sec.warranties.total,
    }
    const meta = [
      lb.elevator.serial_number ? `${t('meta.serial')}: ${lb.elevator.serial_number}` : null,
      t('meta.elevatorId', { id: lb.elevator.id, context: unitCtx(lb.elevator) }),
      lb.elevator.control_group_type ? `${t('meta.control')}: ${lb.elevator.control_group_type}` : null,
      lb.elevator.cabin_door_type ? `${t('meta.door')}: ${lb.elevator.cabin_door_type}` : null,
      lb.elevator.lock_type ? `${t('meta.lock')}: ${lb.elevator.lock_type}` : null,
      `${t('meta.rms')}: ${t(`meta.rmsEvery${[1, 2, 3].includes(lb.location.rms_frequency) ? lb.location.rms_frequency : 1}`)}`,
    ].filter(Boolean) as string[]
    const rms = s.next_rms
    const annual = s.annual_inspection
    const ext = s.fire_extinguishers
    const other = s.other
    const war = s.warranties

    const recordsOf = (key: (typeof RECORD_TABS)[number]) => {
      const all = sec[key].items
      return showSuperseded ? all : all.filter((r) => !r.superseded)
    }
    const hiddenSuperseded = (key: (typeof RECORD_TABS)[number]) => sec[key].items.filter((r) => r.superseded).length

    const addButton = (preset?: ElevatorRecordType) =>
      canAdd ? (
        <Button type="button" size="sm" variant="secondary" className="min-h-11" data-testid="add-record" onClick={() => setDialog({ preset })}>
          <Plus className="h-4 w-4" aria-hidden />
          {t('actions.addRecord')}
        </Button>
      ) : null

    const renderPanel = () => {
      if ((RECORD_TABS as readonly string[]).includes(tab)) {
        const key = tab as (typeof RECORD_TABS)[number]
        const list = recordsOf(key)
        const preset = TAB_PRESET[key]
        const presetAllowed = allowedTypes.includes(preset)
        const hidden = hiddenSuperseded(key)
        return (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {presetAllowed && canAdd ? addButton(preset) : null}
              {hidden > 0 || showSuperseded ? (
                <label className="flex min-h-11 items-center gap-2 text-xs text-zinc-600">
                  <input type="checkbox" className="h-5 w-5 rounded border-zinc-300 sm:h-4 sm:w-4" checked={showSuperseded} onChange={(event) => setShowSuperseded(event.target.checked)} data-testid="show-superseded" />
                  {t('actions.showSuperseded')}
                </label>
              ) : null}
              {isAdmin ? (
                <label className="flex min-h-11 items-center gap-2 text-xs text-zinc-600">
                  <input type="checkbox" className="h-5 w-5 rounded border-zinc-300 sm:h-4 sm:w-4" checked={showRemoved} onChange={(event) => setShowRemoved(event.target.checked)} data-testid="show-removed-records" />
                  {t('actions.showRemoved')}
                </label>
              ) : null}
            </div>
            {list.length === 0 ? (
              <EmptyState
                compact
                icon={key === 'fire_extinguishers' ? Flame : key === 'replaced_parts' ? Wrench : key === 'other' ? ClipboardList : ShieldCheck}
                title={lb.records_available ? t(`empty.${key}`, { context: unitContext }) : t('empty.recordsUnavailable')}
                description={lb.records_available ? (presetAllowed ? t(`empty.${key}Hint`, { context: unitContext }) : t('empty.readOnly')) : undefined}
                testId={`logbook-empty-${key}`}
              />
            ) : (
              <RecordList records={list} canVoid={canVoid} onVoid={(record) => void onRemove(record)} highlightId={highlightId} />
            )}
          </div>
        )
      }
      const kind = tab as (typeof HISTORY_TABS)[number]
      const section = sec[kind]
      return (
        <div className="space-y-3">
          {section.items.length === 0 ? (
            <EmptyState compact icon={ClipboardList} title={t(`empty.${kind}`, { context: unitContext })} testId={`logbook-empty-${kind}`} />
          ) : (
            kind === 'rms' ? <RmsHistory items={sec.rms.items} />
            : kind === 'interventions' ? <InterventionHistory items={sec.interventions.items} />
            : kind === 'findings' ? <FindingHistory items={sec.findings.items} />
            : kind === 'work_orders' ? <WorkOrderHistory items={sec.work_orders.items} />
            : <WarrantyHistory items={sec.warranties.items} locationId={lb.location.id} />
          )}
          {section.total > section.items.length ? (
            <Button type="button" variant="secondary" className="min-h-11" data-testid="logbook-show-all" onClick={() => setLimit(200)}>
              {t('actions.showAll', { total: section.total })}
            </Button>
          ) : null}
        </div>
      )
    }

    return (
      <div className="space-y-4 sm:space-y-6" data-testid="logbook-page" data-elevator-id={lb.elevator.id}>
        <Link
          to={`/dashboard/locations/${lb.location.id}#elevators`}
          className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-zinc-600 underline-offset-2 hover:text-zinc-900 hover:underline"
          data-testid="logbook-back"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t('page.backToLocation', { location: lb.location.name })}
        </Link>

        <Card className="rounded-2xl border border-zinc-200 p-4 shadow-sm sm:p-6" data-testid="logbook-header">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
                <BookOpen className="h-4 w-4" aria-hidden />
                {t('page.title', { context: unitContext })}
              </p>
              <h1 className="flex flex-wrap items-center gap-x-3 gap-y-1 break-words text-2xl font-semibold text-zinc-900 sm:text-3xl" data-testid="logbook-title">
                {lb.elevator.label}
                <UnitTypeBadge unit={lb.elevator} className="text-xs" />
              </h1>
              <p className="break-words text-sm text-zinc-600">{[lb.location.name, lb.location.address].filter(Boolean).join(' · ')}</p>
              <p className="flex flex-wrap gap-x-3 gap-y-0.5 pt-1 text-xs text-zinc-500">
                {meta.map((item) => (
                  <span key={item}>{item}</span>
                ))}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 sm:justify-end">
              {addButton(undefined)}
              <a
                href={pdfUrl(`/api/elevators/${lb.elevator.id}/logbook/pdf`, i18n.language)}
                target="_blank"
                rel="noreferrer"
                onClick={onPdfClick}
                data-testid="export-pdf"
                className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-zinc-900 px-4 text-sm font-semibold text-white transition-colors hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
              >
                <Download className="h-4 w-4" aria-hidden />
                {t('actions.exportPdf')}
              </a>
            </div>
          </div>
        </Card>

        <div role="status" data-testid="logbook-banner" data-state={s.overall_state} className={cn('flex items-start gap-3 rounded-xl border p-4', banner.tone)}>
          <BannerIcon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="text-sm font-semibold">{t(`banner.${s.overall_state}`)}</p>
            <p className="text-sm opacity-90">
              {s.overall_state === 'ok'
                ? t('banner.okHint')
                : s.overall_state === 'none'
                  ? t('banner.noneHint')
                  : t(s.overall_state === 'expired' ? 'banner.expiredHint' : 'banner.expiringHint', { what, date: formatYmd(s.next_expiry?.valid_until, i18n.language) })}
            </p>
          </div>
        </div>

        <section aria-label={t('deadlines.title')} data-testid="logbook-deadlines">
          <h2 className="mb-2 text-sm font-semibold text-zinc-900">{t('deadlines.title')}</h2>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <DeadlineCard icon={CalendarClock} title={t('deadlines.nextRms')} testId="deadline-rms" onOpen={() => selectTab('rms')} tone={rms.state === 'overdue' ? 'bg-rose-100 text-rose-600' : rms.state === 'due_soon' ? 'bg-amber-100 text-amber-600' : undefined}>
              <span className="block text-sm font-semibold text-zinc-900">{rms.due_date ? t('deadlines.rmsDue', { label: rmsLabel(rms.due_date), date: formatYmd(rms.due_date, i18n.language) }) : '—'}</span>
              <span className={cn(chipClass, RMS_TONE[rms.state])} data-testid="deadline-rms-state" data-state={rms.state}>{t(`deadlines.rmsState.${rms.state}`)}</span>
              <span className="block text-xs text-zinc-500">
                {[rms.overdue_since ? t('deadlines.rmsOverdue', { label: rmsLabel(rms.overdue_since) }) : null, rms.last_visit_date ? t('deadlines.rmsLast', { label: rmsLabel(rms.last_visit_date), date: formatYmd(rms.last_visit_date, i18n.language) }) : t('deadlines.rmsNever')].filter(Boolean).join(' · ')}
              </span>
            </DeadlineCard>
            <DeadlineCard icon={ShieldCheck} title={t('deadlines.annual')} testId="deadline-annual" onOpen={() => selectTab('inspections')}>
              {annual ? (
                <>
                  <span className="block text-sm font-semibold text-zinc-900">{t('deadlines.annualValidUntil', { date: formatYmd(annual.valid_until, i18n.language) })}</span>
                  <RecordStateBadge record={annual} />
                  <span className="block text-xs text-zinc-500">{t('deadlines.annualDone', { date: formatYmd(annual.performed_on, i18n.language) })}</span>
                </>
              ) : (
                <span className="block text-sm font-semibold text-zinc-500">{t('deadlines.annualNone')}</span>
              )}
            </DeadlineCard>
            <DeadlineCard icon={Flame} title={t('deadlines.extinguishers')} testId="deadline-extinguishers" onOpen={() => selectTab('fire_extinguishers')}>
              {ext.count > 0 && ext.nearest ? (
                <>
                  <span className="block text-sm font-semibold text-zinc-900">{t('deadlines.extinguishersCount', { count: ext.count })}</span>
                  <RecordStateBadge record={ext.nearest} />
                  <span className="block text-xs text-zinc-500">{t('deadlines.nearest', { what: recordName(t, ext.nearest), date: formatYmd(ext.nearest.valid_until, i18n.language) })}</span>
                </>
              ) : (
                <span className="block text-sm font-semibold text-zinc-500">{t('deadlines.extinguishersNone')}</span>
              )}
            </DeadlineCard>
            <DeadlineCard icon={ClipboardList} title={t('deadlines.other')} testId="deadline-other" onOpen={() => selectTab('other')}>
              {other.count > 0 && other.nearest ? (
                <>
                  <span className="block text-sm font-semibold text-zinc-900">{recordName(t, other.nearest)}</span>
                  <RecordStateBadge record={other.nearest} />
                  <span className="block text-xs text-zinc-500">{t('row.until', { date: formatYmd(other.nearest.valid_until, i18n.language) })}</span>
                </>
              ) : (
                <span className="block text-sm font-semibold text-zinc-500">{t('deadlines.otherNone')}</span>
              )}
            </DeadlineCard>
            <DeadlineCard icon={ShieldCheck} title={t('deadlines.warranties')} testId="deadline-warranties" onOpen={() => selectTab('warranties')}>
              {war.in_force > 0 && war.nearest ? (
                <>
                  <span className="block text-sm font-semibold text-zinc-900">{t('deadlines.warrantiesInForce', { count: war.in_force })}</span>
                  <span className="block text-xs text-zinc-500">
                    {[t('row.warrantyUntil', { date: formatYmd(war.nearest.end_date, i18n.language) }), war.expiring > 0 ? t('deadlines.warrantiesExpiring', { count: war.expiring }) : null].filter(Boolean).join(' · ')}
                  </span>
                </>
              ) : (
                <span className="block text-sm font-semibold text-zinc-500">{t('deadlines.warrantiesNone')}</span>
              )}
            </DeadlineCard>
            <DeadlineCard icon={Wrench} title={t('deadlines.findings')} testId="deadline-findings" onOpen={() => selectTab('findings')} tone={s.open_findings_out_of_service > 0 ? 'bg-rose-100 text-rose-600' : s.open_findings > 0 ? 'bg-amber-100 text-amber-600' : undefined}>
              {s.open_findings > 0 ? (
                <>
                  <span className="block text-sm font-semibold text-zinc-900">{t('deadlines.findingsOpen', { count: s.open_findings })}</span>
                  {s.open_findings_out_of_service > 0 ? <Badge className="border-rose-200 bg-rose-50 text-rose-700">{t('deadlines.findingsUrgent', { count: s.open_findings_out_of_service })}</Badge> : null}
                </>
              ) : (
                <span className="block text-sm font-semibold text-zinc-500">{t('deadlines.findingsNone')}</span>
              )}
            </DeadlineCard>
          </div>
        </section>

        <section className="min-w-0 rounded-xl border border-zinc-200 bg-white p-4 shadow-sm sm:p-5" data-testid="logbook-sections" ref={panelRef}>
          <div role="tablist" aria-label={t('tabs.label')} className="-mx-1 mb-4 flex gap-1 overflow-x-auto px-1 pb-1" data-testid="logbook-tabs">
            {TABS.map((id2, index) => (
              <button
                key={id2}
                type="button"
                role="tab"
                id={`logbook-tab-${id2}`}
                aria-selected={tab === id2}
                aria-controls="logbook-panel"
                tabIndex={tab === id2 ? 0 : -1}
                data-testid={`logbook-tab-${id2}`}
                onClick={() => setTab(id2)}
                onKeyDown={(event) => onTabKeyDown(event, index)}
                className={cn(
                  'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400',
                  tab === id2 ? 'border-zinc-900 bg-zinc-900 font-semibold text-white' : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
                )}
              >
                {t(`tabs.${id2}`)}
                <span className={cn('rounded-full px-1.5 text-xs', tab === id2 ? 'bg-white/20' : 'bg-zinc-100 text-zinc-600')} data-testid={`logbook-count-${id2}`}>{counts[id2]}</span>
              </button>
            ))}
          </div>
          <div role="tabpanel" id="logbook-panel" aria-labelledby={`logbook-tab-${tab}`} tabIndex={0} data-testid={`logbook-panel-${tab}`} className="focus-visible:outline-none">
            {renderPanel()}
          </div>
        </section>

        {dialog ? (
          <RecordFormDialog
            unit={lb.elevator}
            open
            onOpenChange={(open) => { if (!open) setDialog(null) }}
            elevatorId={lb.elevator.id}
            locationId={lb.location.id}
            allowedTypes={allowedTypes}
            presetType={dialog.preset ?? ((RECORD_TABS as readonly string[]).includes(tab) ? TAB_PRESET[tab as (typeof RECORD_TABS)[number]] : undefined)}
          />
        ) : null}
      </div>
    )
  }
}

export default ElevatorLogbookPage
