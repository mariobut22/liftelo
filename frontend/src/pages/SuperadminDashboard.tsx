import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Building2, ChevronRight, ClipboardList, Clock, LogOut, Mail, Plus, Search, ShieldCheck, Users, Wallet, Wrench, X, type LucideIcon } from 'lucide-react'

import { toast } from 'sonner'
import { API_BASE_URL, getSuperadminCompanies, getSuperadminStats, sendSuperadminTestMail } from '../services/api'
import type { SuperadminCompanyRow, SuperadminStats } from '../types/superadmin'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import EmptyState from '../components/ui/empty-state'
import ResetFiltersButton from '../components/ui/reset-filters-button'
import { Skeleton } from '../components/ui/skeleton'
import { CardSkeleton, ListSkeleton, TableSkeletonRows } from '../components/ui/skeletons'
import CreateCompanyModal from '../components/superadmin/CreateCompanyModal'
import PurgeUserCard from '../components/superadmin/PurgeUserCard'
import RevenuePanel from '../components/superadmin/RevenuePanel'
import HealthPanel from '../components/superadmin/HealthPanel'
import AuditPanel from '../components/superadmin/AuditPanel'
import GrowthPanel from '../components/superadmin/GrowthPanel'
import { InitialsAvatar } from '../components/superadmin/SuperadminBits'
import { SELECT_CLASS } from '../lib/superadminUi'
import useAuthStore from '../store/authStore'
import { getLocale } from '../i18n'
import { useTranslation } from 'react-i18next'
import { Input } from '../components/ui/input'
import { ActivityCell, PlanBadge, StatusCell, UsageCell } from '../components/superadmin/CompanyCells'
import { useOverviewStatusLabel } from '../hooks/useOverviewStatusLabel'
import useBetaMode from '../hooks/useBetaMode'
import { useFormat } from '../lib/format'
import { cn } from '../lib/utils'
import {
  ALERT_KEYS,
  OVERVIEW_STATUSES,
  compareCompanies,
  getAlerts,
  getOverviewStatus,
  type AlertKey,
  type OverviewStatus,
  type SortKey,
} from '../lib/superadminOverview'

const TABS = ['companies', 'revenue', 'health', 'audit', 'growth'] as const
type DashboardTab = (typeof TABS)[number]

const CARD_CLASS = 'rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm sm:p-6'

function KpiCard({ icon: Icon, label, value, loading }: { icon: LucideIcon; label: string; value: ReactNode; loading: boolean }) {
  return (
    <Card className="rounded-2xl border border-zinc-200 p-4 shadow-sm sm:p-5" data-testid="superadmin-kpi">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 text-xs text-zinc-500 sm:text-sm">{label}</p>
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-600" aria-hidden="true">
          <Icon className="h-4 w-4" />
        </span>
      </div>
      {loading ? <Skeleton className="mt-3 h-8 w-1/3" /> : <p className="mt-2 text-2xl font-semibold tabular-nums text-zinc-900">{value}</p>}
    </Card>
  )
}

function SuperadminDashboard() {
  const { t } = useTranslation()
  const { beta } = useBetaMode()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const tabParam = searchParams.get('tab')
  const tab: DashboardTab = TABS.find((item) => item === tabParam) ?? 'companies'
  const selectTab = (next: DashboardTab) => {
    setSearchParams(next === 'companies' ? {} : { tab: next }, { replace: true })
  }

  const [companies, setCompanies] = useState<SuperadminCompanyRow[]>([])
  const [stats, setStats] = useState<SuperadminStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [statsLoading, setStatsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [testMailSending, setTestMailSending] = useState(false)
  const [year, setYear] = useState(() => new Date().getFullYear())
  const [month, setMonth] = useState<number | 'all'>('all')
  const [now, setNow] = useState(() => Date.now()) // refreshed whenever the companies are (re)loaded
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<OverviewStatus | 'all'>('all')
  const [alertFilter, setAlertFilter] = useState<AlertKey | null>(null)
  const [sortKey, setSortKey] = useState<SortKey>('created')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const statusLabel = useOverviewStatusLabel()
  const { formatNumber } = useFormat()
  const logout = useAuthStore((state) => state.logout)
  const handleTestMail = async () => {
    setTestMailSending(true)
    try {
      const result = await sendSuperadminTestMail()
      if (result.ok) {
        toast.success(t('superadmin:testMailSent', { to: result.to ?? '', from: result.from ?? '' }))
      } else {
        // Diagnostic tool: the real SMTP error text (no secrets, sanitized by the backend) is shown on purpose.
        toast.error(t('superadmin:testMailFailed', { error: result.error ?? '' }))
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('common:apiErrors.generic'))
    } finally {
      setTestMailSending(false)
    }
  }
  const handleLogout = async () => {
    try {
      await fetch(`${API_BASE_URL}/api/logout`, {
        method: 'POST',
        credentials: 'include',
      })
    } catch (err) {
      console.warn('Logout failed', err)
    } finally {
      logout()
    }
  }

  const fetchCompanies = async () => {
    setLoading(true)
    setError(null)
    try {
      const data = await getSuperadminCompanies()
      setCompanies(data)
      setNow(Date.now())
    } catch (err) {
      console.error('Failed to fetch companies', err)
      setError(t('superadmin:superadminDashboard.unableLoadCompanies'))
    } finally {
      setLoading(false)
    }
  }

  const fetchStats = async (nextYear: number, nextMonth: number | 'all') => {
    setStatsLoading(true)
    setStatsError(null)
    try {
      const data = await getSuperadminStats({
        year: nextYear,
        month: nextMonth === 'all' ? undefined : nextMonth,
      })
      setStats(data)
    } catch (err) {
      console.error('Failed to fetch superadmin stats', err)
      setStatsError(t('superadmin:superadminDashboard.unableLoadStats'))
    } finally {
      setStatsLoading(false)
    }
  }

  useEffect(() => {
    void fetchCompanies()
    // load once; the error text is translated when the request fails
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    void fetchStats(year, month)
    // reload only when the filters change; the error text is translated when the request fails
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year, month])

  const kpis: Array<{ key: string; icon: LucideIcon; label: string; value: number }> = [
    { key: 'companies', icon: Building2, label: t('superadmin:superadminDashboard.totalCompanies'), value: stats?.totalCompanies ?? 0 },
    { key: 'users', icon: Users, label: t('superadmin:superadminDashboard.totalUsers'), value: stats?.totalUsers ?? 0 },
    { key: 'trials', icon: Clock, label: t('superadmin:superadminDashboard.kpiTrials'), value: stats?.byStatus?.trial ?? 0 },
    { key: 'active', icon: Wallet, label: t('superadmin:superadminDashboard.kpiActive'), value: stats?.byStatus?.active ?? 0 },
    { key: 'rms', icon: ClipboardList, label: t('superadmin:superadminDashboard.totalRms'), value: stats?.totalRms ?? 0 },
    { key: 'interventions', icon: Wrench, label: t('superadmin:superadminDashboard.totalInterventions'), value: stats?.totalInterventions ?? 0 },
  ]

  const monthOptions = useMemo(
    () => [
      { value: 'all' as const, label: t('superadmin:superadminDashboard.allMonths') },
      ...Array.from({ length: 12 }, (_, index) => ({
        value: index + 1,
        label: new Date(2024, index, 1).toLocaleString(getLocale(), { month: 'long' }),
      })),
    ],
    [t]
  )

  const yearOptions = useMemo(() => {
    const currentYear = new Date().getFullYear()
    return [currentYear - 1, currentYear, currentYear + 1]
  }, [])

  const alertsByCompany = useMemo(() => new Map(companies.map((company) => [company.id, getAlerts(company, now, beta)])), [companies, now, beta])
  const alertCounts = useMemo(() => {
    const counts: Record<AlertKey, number> = { trialEnding: 0, expired: 0, billing: 0, overLimit: 0, inactive: 0 }
    for (const list of alertsByCompany.values()) for (const key of list) counts[key] += 1
    return counts
  }, [alertsByCompany])

  const statusCounts = useMemo(() => {
    const counts = {} as Record<OverviewStatus, number>
    for (const status of OVERVIEW_STATUSES) counts[status] = 0
    for (const company of companies) counts[getOverviewStatus(company)] += 1
    return counts
  }, [companies])

  const visibleCompanies = useMemo(() => {
    const query = search.trim().toLowerCase()
    const filtered = companies.filter((company) => {
      if (query && !company.name.toLowerCase().includes(query)) return false
      if (statusFilter !== 'all' && getOverviewStatus(company) !== statusFilter) return false
      if (alertFilter && !alertsByCompany.get(company.id)?.includes(alertFilter)) return false
      return true
    })
    const direction = sortDir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => direction * compareCompanies(a, b, sortKey) || b.id - a.id)
  }, [companies, search, statusFilter, alertFilter, alertsByCompany, sortKey, sortDir])

  const hasFilters = search.trim() !== '' || statusFilter !== 'all' || alertFilter !== null
  const clearFilters = () => {
    setSearch('')
    setStatusFilter('all')
    setAlertFilter(null)
  }

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'name' || key === 'status' ? 'asc' : 'desc')
    }
  }

  const sortOptions: Array<{ key: SortKey; label: string }> = [
    { key: 'created', label: t('superadmin:superadminDashboard.sortCreated') },
    { key: 'name', label: t('common:labels.name') },
    { key: 'status', label: t('superadmin:superadminDashboard.statusColumn') },
    { key: 'users', label: t('superadmin:superadminDashboard.users') },
    { key: 'locations', label: t('superadmin:superadminDashboard.locations') },
    { key: 'rms', label: 'RMS' },
    { key: 'interventions', label: t('common:labels.interventions') },
    { key: 'activity', label: t('superadmin:superadminDashboard.lastActivity') },
  ]

  const SortHeader = ({ column, label, className }: { column: SortKey; label: string; className?: string }) => (
    <th
      className={cn('px-4 py-1 text-left font-medium text-zinc-500', className)}
      aria-sort={sortKey === column ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        onClick={() => toggleSort(column)}
        className="inline-flex min-h-10 items-center gap-1 rounded hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      >
        {label}
        <span aria-hidden className={sortKey === column ? 'text-zinc-900' : 'text-zinc-300'}>
          {sortKey === column ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}
        </span>
      </button>
    </th>
  )

  const chipClass = (active: boolean) =>
    cn(
      'inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9',
      active ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
    )
  const chipCountClass = (active: boolean) =>
    cn('rounded-full px-1.5 text-xs font-semibold tabular-nums', active ? 'bg-white/20 text-white' : 'bg-zinc-100 text-zinc-600')

  return (
    <div className="min-h-full w-full max-w-full overflow-x-clip bg-zinc-50">
      <div className="mx-auto w-full min-w-0 max-w-7xl space-y-4 px-4 py-4 sm:space-y-6 sm:px-6 sm:py-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-zinc-900 text-white" aria-hidden="true">
              <ShieldCheck className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 sm:text-3xl">{t('superadmin:superadminDashboard.superadminDashboard')}</h1>
              <p className="text-sm text-zinc-500">{t('superadmin:superadminDashboard.overviewAllCompaniesActivity')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button onClick={() => setCreateOpen(true)} className="max-sm:h-11 max-sm:flex-1">
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t('superadmin:createCompany')}
            </Button>
            <Button variant="outline" onClick={handleLogout} className="max-sm:h-11">
              <LogOut className="h-4 w-4" aria-hidden="true" />
              {t('common:actions.signOut')}
            </Button>
          </div>
        </div>

        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={handleTestMail} disabled={testMailSending} data-testid="superadmin-test-mail" className="max-sm:h-11 max-sm:w-full">
            <Mail className="h-4 w-4" aria-hidden="true" />
            {testMailSending ? t('superadmin:testMailSending') : t('superadmin:testMail')}
          </Button>
        </div>

        <div className="sticky top-0 z-20 -mx-4 border-b border-zinc-200 bg-zinc-50/95 px-4 backdrop-blur sm:-mx-6 sm:px-6" data-testid="superadmin-tabbar">
          <div
            role="tablist"
            aria-label={t('superadmin:monitoring.tabsLabel')}
            className="mx-auto flex w-full max-w-7xl gap-1 overflow-x-auto"
          >
            {TABS.map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                id={`superadmin-tab-${item}`}
                aria-selected={tab === item}
                aria-controls="superadmin-tabpanel"
                onClick={() => selectTab(item)}
                className={cn(
                  '-mb-px inline-flex min-h-11 shrink-0 items-center whitespace-nowrap border-b-2 px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400',
                  tab === item ? 'border-zinc-900 text-zinc-900' : 'border-transparent text-zinc-500 hover:text-zinc-800'
                )}
              >
                {t(`superadmin:monitoring.tabs.${item}`)}
              </button>
            ))}
          </div>
        </div>

        <div id="superadmin-tabpanel" role="tabpanel" aria-labelledby={`superadmin-tab-${tab}`} className="space-y-4 sm:space-y-6">
        {tab === 'revenue' ? <RevenuePanel /> : null}
        {tab === 'health' ? <HealthPanel /> : null}
        {tab === 'audit' ? <AuditPanel /> : null}
        {tab === 'growth' ? <GrowthPanel /> : null}
        {tab === 'companies' ? (
        <>
        <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 xl:grid-cols-6 [&>*]:min-w-0">
          {kpis.map((kpi) => (
            <KpiCard key={kpi.key} icon={kpi.icon} label={kpi.label} value={formatNumber(kpi.value)} loading={statsLoading && !stats} />
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-zinc-200 bg-white px-4 py-3 shadow-sm">
          <label className="flex items-center gap-2 text-sm text-zinc-600">
            <span>{t('superadmin:superadminDashboard.year')}</span>
            <select className={SELECT_CLASS} value={year} onChange={(event) => setYear(Number(event.target.value))}>
              {yearOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm text-zinc-600">
            <span>{t('superadmin:superadminDashboard.month')}</span>
            <select
              className={SELECT_CLASS}
              value={month}
              onChange={(event) => {
                const value = event.target.value
                setMonth(value === 'all' ? 'all' : Number(value))
              }}
            >
              {monthOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          {statsLoading ? (
            <span className="text-sm text-zinc-500" role="status">{t('superadmin:superadminDashboard.loadingStatistics')}</span>
          ) : statsError ? (
            <span className="text-sm text-rose-600">{statsError}</span>
          ) : null}
        </div>

        {stats?.signups ? (
          <p className="text-sm text-zinc-600" data-testid="superadmin-signups">
            {t('superadmin:superadminDashboard.signups', {
              days7: stats.signups.last_7_days,
              days30: stats.signups.last_30_days,
              blocked7: stats.signups.blocked_last_7_days,
            })}
          </p>
        ) : null}

        {loading && companies.length === 0 ? (
          <CardSkeleton rows={1} />
        ) : (
        <div className={CARD_CLASS}>
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-zinc-900">{t('superadmin:superadminDashboard.alerts.title')}</h2>
            {alertFilter ? (
              <button
                type="button"
                onClick={() => setAlertFilter(null)}
                className="inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-xs text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                {t('superadmin:superadminDashboard.alerts.clear')}
              </button>
            ) : null}
          </div>
          {error ? (
            <p className="text-sm text-zinc-400">—</p>
          ) : ALERT_KEYS.every((key) => alertCounts[key] === 0) ? (
            <p className="text-sm text-zinc-500">{t('superadmin:superadminDashboard.alerts.allClear')}</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {ALERT_KEYS.filter((key) => alertCounts[key] > 0).map((key) => {
                const active = alertFilter === key
                const danger = key === 'expired' || key === 'billing'
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    title={active ? t('superadmin:superadminDashboard.alerts.filterActive') : undefined}
                    onClick={() => setAlertFilter(active ? null : key)}
                    className={cn(
                      'inline-flex min-h-11 items-center gap-2 rounded-full border px-3 py-1.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9',
                      active
                        ? 'border-zinc-900 bg-zinc-900 text-white'
                        : danger
                        ? 'border-red-200 bg-red-50 text-red-700 hover:bg-red-100'
                        : 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                    )}
                  >
                    <span className="font-semibold tabular-nums">{alertCounts[key]}</span>
                    <span>{t(`superadmin:superadminDashboard.alerts.${key}`)}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
        )}

        <div className={CARD_CLASS}>
          <div className="mb-4 flex flex-col gap-3">
            <h2 className="text-lg font-semibold text-zinc-900">{t('superadmin:superadminDashboard.companies')}</h2>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative sm:max-w-xs sm:flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" aria-hidden="true" />
                <Input
                  type="text"
                  inputMode="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={t('superadmin:superadminDashboard.searchPlaceholder')}
                  aria-label={t('superadmin:superadminDashboard.searchPlaceholder')}
                  className="h-11 pl-9 pr-11 sm:h-10 sm:pr-9"
                />
                {search ? (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    aria-label={t('superadmin:superadminDashboard.clearSearch')}
                    className="absolute right-0 top-1/2 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:h-10 sm:w-9"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="flex items-center gap-2 md:hidden">
                <select
                  className={cn(SELECT_CLASS, 'min-w-0 flex-1')}
                  value={sortKey}
                  aria-label={t('superadmin:superadminDashboard.sortBy')}
                  onChange={(event) => setSortKey(event.target.value as SortKey)}
                >
                  {sortOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {t('superadmin:superadminDashboard.sortBy')}: {option.label}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 w-11 shrink-0 px-0"
                  aria-label={sortDir === 'asc' ? t('superadmin:superadminDashboard.sortAscending') : t('superadmin:superadminDashboard.sortDescending')}
                  onClick={() => setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'))}
                >
                  {sortDir === 'asc' ? '↑' : '↓'}
                </Button>
              </div>
              {!loading && !error ? (
                <span className="text-xs text-zinc-500 sm:ml-auto">
                  {t('superadmin:superadminDashboard.showing', { shown: visibleCompanies.length, total: companies.length })}
                </span>
              ) : null}
            </div>
            {!loading && !error && companies.length > 0 ? (
              <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:-mx-6 sm:px-6" role="group" aria-label={t('superadmin:superadminDashboard.statusFilter')} data-testid="status-chips">
                <button type="button" aria-pressed={statusFilter === 'all'} onClick={() => setStatusFilter('all')} className={chipClass(statusFilter === 'all')}>
                  {t('superadmin:superadminDashboard.allStatuses')}
                  <span className={chipCountClass(statusFilter === 'all')}>{companies.length}</span>
                </button>
                {OVERVIEW_STATUSES.filter((status) => statusCounts[status] > 0 || statusFilter === status).map((status) => {
                  const active = statusFilter === status
                  return (
                    <button key={status} type="button" aria-pressed={active} onClick={() => setStatusFilter(active ? 'all' : status)} className={chipClass(active)}>
                      {statusLabel(status)}
                      <span className={chipCountClass(active)}>{statusCounts[status]}</span>
                    </button>
                  )
                })}
                <ResetFiltersButton active={hasFilters} onReset={clearFilters} className="min-h-11 shrink-0 gap-2 sm:min-h-9" />
              </div>
            ) : null}
          </div>

          {loading ? (
            <>
              <ListSkeleton rows={3} className="grid gap-3 md:hidden" />
              <div className="hidden md:block">
                <table className="min-w-full text-sm">
                  <tbody>
                    <TableSkeletonRows rows={5} columns={7} />
                  </tbody>
                </table>
              </div>
            </>
          ) : error ? (
            <div className="flex flex-col items-center gap-3 py-6 text-center">
              <p className="text-sm text-rose-600">{error}</p>
              <Button variant="outline" size="sm" onClick={() => void fetchCompanies()}>
                {t('superadmin:superadminDashboard.retry')}
              </Button>
            </div>
          ) : companies.length === 0 ? (
            <EmptyState
              compact
              icon={Building2}
              title={t('superadmin:superadminDashboard.noCompaniesFound')}
              description={t('superadmin:superadminDashboard.noCompaniesHint')}
              action={
                <Button onClick={() => setCreateOpen(true)}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  {t('superadmin:createCompany')}
                </Button>
              }
            />
          ) : visibleCompanies.length === 0 ? (
            <EmptyState
              compact
              icon={Search}
              title={t('superadmin:superadminDashboard.noResults')}
              action={
                hasFilters ? (
                  <Button variant="outline" size="sm" onClick={clearFilters}>
                    {t('superadmin:superadminDashboard.clearFilters')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <ul className="space-y-3 md:hidden">
                {visibleCompanies.map((company) => (
                  <li key={company.id} className="relative rounded-xl border border-zinc-200 p-3 transition-colors focus-within:ring-2 focus-within:ring-zinc-400 hover:bg-zinc-50">
                    <div className="flex items-start gap-3">
                      <InitialsAvatar name={company.name} />
                      <div className="min-w-0 flex-1">
                        <div className="break-words font-medium text-zinc-900">
                          <Link
                            to={`/superadmin/companies/${company.id}`}
                            aria-label={t('superadmin:superadminDashboard.openCompany', { name: company.name })}
                            className="outline-none after:absolute after:inset-0 after:content-['']"
                          >
                            {company.name}
                          </Link>
                        </div>
                        <PlanBadge company={company} />
                      </div>
                      <ChevronRight className="mt-2 h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-3">
                      <StatusCell company={company} now={now} />
                      <UsageCell company={company} />
                    </div>
                    <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-zinc-100 pt-3 text-center text-xs text-zinc-500">
                      <div>
                        <dd className="text-base font-semibold tabular-nums text-zinc-900">{formatNumber(company.total_locations)}</dd>
                        <dt>{t('superadmin:superadminDashboard.locations')}</dt>
                      </div>
                      <div>
                        <dd className="text-base font-semibold tabular-nums text-zinc-900">{formatNumber(company.total_rms)}</dd>
                        <dt>RMS</dt>
                      </div>
                      <div>
                        <dd className="text-base font-semibold tabular-nums text-zinc-900">{formatNumber(company.total_interventions)}</dd>
                        <dt>{t('common:labels.interventions')}</dt>
                      </div>
                    </dl>
                    <div className="mt-3 flex items-center justify-between gap-2 border-t border-zinc-100 pt-3 text-xs text-zinc-500">
                      <span>{t('superadmin:superadminDashboard.lastActivity')}</span>
                      <ActivityCell company={company} now={now} />
                    </div>
                  </li>
                ))}
              </ul>

              <div className="hidden overflow-x-auto md:block">
                <table className="min-w-full divide-y divide-zinc-200 text-sm">
                  <thead className="bg-zinc-50">
                    <tr>
                      <SortHeader column="name" label={t('common:labels.name')} />
                      <SortHeader column="status" label={t('superadmin:superadminDashboard.statusColumn')} />
                      <SortHeader column="users" label={t('superadmin:superadminDashboard.users')} />
                      <SortHeader column="locations" label={t('superadmin:superadminDashboard.locations')} />
                      <SortHeader column="rms" label="RMS" />
                      <SortHeader column="interventions" label={t('common:labels.interventions')} />
                      <SortHeader column="activity" label={t('superadmin:superadminDashboard.lastActivity')} />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100">
                    {visibleCompanies.map((company) => (
                      <tr key={company.id} className="cursor-pointer align-top transition-colors focus-within:bg-zinc-50 hover:bg-zinc-50" onClick={() => navigate(`/superadmin/companies/${company.id}`)}>
                        <td className="px-4 py-3">
                          <div className="flex items-start gap-3">
                            <InitialsAvatar name={company.name} />
                            <div className="min-w-0">
                              <div className="font-medium text-zinc-900">
                                <Link
                                  to={`/superadmin/companies/${company.id}`}
                                  aria-label={t('superadmin:superadminDashboard.openCompany', { name: company.name })}
                                  className="rounded underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                                  onClick={(event) => event.stopPropagation()}
                                >
                                  {company.name}
                                </Link>
                              </div>
                              <PlanBadge company={company} />
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <StatusCell company={company} now={now} />
                        </td>
                        <td className="px-4 py-3">
                          <UsageCell company={company} />
                        </td>
                        <td className="px-4 py-3 tabular-nums text-zinc-600">{formatNumber(company.total_locations)}</td>
                        <td className="px-4 py-3 tabular-nums text-zinc-600">{formatNumber(company.total_rms)}</td>
                        <td className="px-4 py-3 tabular-nums text-zinc-600">{formatNumber(company.total_interventions)}</td>
                        <td className="px-4 py-3">
                          <ActivityCell company={company} now={now} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>

        <PurgeUserCard />
        </>
        ) : null}
        </div>

        <CreateCompanyModal
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreated={fetchCompanies}
        />
      </div>
    </div>
  )
}

export default SuperadminDashboard
