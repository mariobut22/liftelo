import { useMemo, useState } from 'react'
import { AlertTriangle, ArrowLeft, Search, UserX, X } from 'lucide-react'
import { Link, Navigate } from 'react-router-dom'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import AssigneeBadge from '../components/assignments/AssigneeBadge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import EmptyState from '../components/ui/empty-state'
import { ListSkeleton } from '../components/ui/skeletons'
import { useInvalidateAssignments, useLocationAssignments } from '../hooks/queries/useLocationAssignments'
import useLocations from '../hooks/queries/useLocations'
import { cn } from '../lib/utils'
import { ApiError, bulkAssignLocations } from '../services/api'
import useAuthStore from '../store/authStore'

const MAX_PER_REQUEST = 500

type Filter = { kind: 'all' } | { kind: 'unassigned' } | { kind: 'inactive' } | { kind: 'person'; id: number }

/**
 * Admin screen "Assignments" (/dashboard/assignments): split the locations between technicians.
 * Mobile-first: summary chips (tap = filter) -> search -> list of locations with checkboxes -> sticky bar "assign to <person>".
 * Data: GET /api/locations (assignee per row) + GET /api/location-assignments (counts, assignable people, inactive warning).
 * Writes: POST /api/location-assignments/bulk (all or nothing per request).
 */
function Assignments() {
  const { t } = useTranslation('assignments')
  const isAdmin = useAuthStore((state) => state.isAdmin())
  const invalidate = useInvalidateAssignments()
  const assignments = useLocationAssignments()
  const locationsQuery = useLocations()
  const [filter, setFilter] = useState<Filter>({ kind: 'all' })
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [target, setTarget] = useState('')
  const [saving, setSaving] = useState(false)

  const data = assignments.data
  const locations = useMemo(() => locationsQuery.data ?? [], [locationsQuery.data])
  const inactiveIds = useMemo(() => new Set(data?.inactive_assignee_location_ids ?? []), [data])

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase()
    return locations
      .filter((location) => {
        if (filter.kind === 'unassigned' && location.assignee) return false
        if (filter.kind === 'person' && location.assignee?.id !== filter.id) return false
        if (filter.kind === 'inactive' && !inactiveIds.has(location.id)) return false
        if (!query) return true
        return [location.name, location.address].filter(Boolean).some((value) => String(value).toLowerCase().includes(query))
      })
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  }, [locations, filter, search, inactiveIds])

  if (!isAdmin) return <Navigate to="/dashboard/locations" replace />

  const unavailable = assignments.isError
  const toggle = (id: number, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const allShownSelected = visible.length > 0 && visible.every((location) => selected.has(location.id))
  const selectedIds = [...selected].filter((id) => locations.some((location) => location.id === id))

  const apply = async (userId: number | null) => {
    if (!selectedIds.length) return
    setSaving(true)
    try {
      for (let i = 0; i < selectedIds.length; i += MAX_PER_REQUEST) {
        await bulkAssignLocations(userId, selectedIds.slice(i, i + MAX_PER_REQUEST))
      }
      await invalidate()
      toast.success(userId === null ? t('page.unassignedToast') : t('page.assignedToast'))
      setSelected(new Set())
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : t('page.bulkError'))
    } finally {
      setSaving(false)
    }
  }

  const chip = (active: boolean) =>
    cn(
      'flex min-h-11 min-w-[7.5rem] shrink-0 flex-col items-start justify-center rounded-xl border px-3 py-1.5 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400',
      active ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
    )

  return (
    <div className="space-y-4 pb-28" data-testid="assignments-page">
      <div>
        <Link to="/dashboard/locations" className="inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-zinc-600 hover:text-zinc-900">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {t('locations:locationDetail.backToLocations')}
        </Link>
        <h1 className="text-2xl font-semibold text-zinc-900">{t('page.title')}</h1>
        <p className="text-sm text-zinc-500">{t('page.subtitle')}</p>
      </div>

      {assignments.isLoading || locationsQuery.isLoading ? (
        <ListSkeleton />
      ) : unavailable ? (
        <Card className="rounded-xl border border-zinc-200 p-6 text-center text-sm text-zinc-600" data-testid="assignments-unavailable">
          {assignments.error instanceof ApiError && assignments.error.status === 503 ? t('page.unavailable') : t('page.loadError')}
        </Card>
      ) : (
        <>
          <section aria-label={t('page.peopleHeading')} className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" data-testid="assignments-summary">
            <button type="button" data-testid="filter-all" aria-pressed={filter.kind === 'all'} onClick={() => setFilter({ kind: 'all' })} className={chip(filter.kind === 'all')}>
              <span className="text-xs opacity-80">{t('filter.all')}</span>
              <span className="text-lg font-semibold leading-tight">{data?.total_locations ?? locations.length}</span>
            </button>
            <button type="button" data-testid="filter-unassigned" aria-pressed={filter.kind === 'unassigned'} onClick={() => setFilter({ kind: 'unassigned' })} className={chip(filter.kind === 'unassigned')}>
              <span className="text-xs opacity-80">{t('page.unassignedCard')}</span>
              <span className="text-lg font-semibold leading-tight" data-testid="count-unassigned">{data?.unassigned_count ?? 0}</span>
            </button>
            {(data?.counts ?? []).map((person) => (
              <button
                key={person.user_id}
                type="button"
                data-testid={`filter-person-${person.user_id}`}
                aria-pressed={filter.kind === 'person' && filter.id === person.user_id}
                onClick={() => setFilter({ kind: 'person', id: person.user_id })}
                className={chip(filter.kind === 'person' && filter.id === person.user_id)}
              >
                <span className="max-w-[9rem] truncate text-xs opacity-80">{person.name}</span>
                <span className="text-lg font-semibold leading-tight" data-testid={`count-person-${person.user_id}`}>{person.location_count}</span>
              </button>
            ))}
          </section>

          {(data?.inactive_assignee_count ?? 0) > 0 ? (
            <div role="alert" data-testid="inactive-warning" className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">{t('page.inactiveCount', { count: data?.inactive_assignee_count ?? 0 })}</span>
              <Button size="sm" variant="secondary" className="min-h-9" data-testid="inactive-show" onClick={() => setFilter({ kind: 'inactive' })}>
                {t('page.showInactive')}
              </Button>
            </div>
          ) : null}

          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" aria-hidden />
            <input
              type="search"
              data-testid="assignments-search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('page.search')}
              aria-label={t('page.search')}
              className="h-11 w-full rounded-lg border border-zinc-200 bg-white pl-9 pr-3 text-sm text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            />
          </div>

          {visible.length === 0 ? (
            <EmptyState compact icon={UserX} title={locations.length ? t('page.noLocations') : t('page.noLocationsAtAll')} />
          ) : (
            <>
              <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-1 text-sm font-medium text-zinc-700">
                <input
                  type="checkbox"
                  data-testid="select-all-shown"
                  checked={allShownSelected}
                  onChange={(event) => {
                    setSelected((prev) => {
                      const next = new Set(prev)
                      visible.forEach((location) => (event.target.checked ? next.add(location.id) : next.delete(location.id)))
                      return next
                    })
                  }}
                  className="h-5 w-5 rounded border-zinc-300"
                />
                {t('page.selectAllShown')}
                <span className="font-normal text-zinc-400">({t('page.locationCount', { count: visible.length })})</span>
              </label>
              <ul className="space-y-2" data-testid="assignments-list">
                {visible.map((location) => (
                  <li key={location.id}>
                    <label
                      data-testid="assignment-row"
                      data-location-id={location.id}
                      className={cn(
                        'flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border bg-white px-3 py-2',
                        selected.has(location.id) ? 'border-zinc-900 ring-1 ring-zinc-900' : 'border-zinc-200'
                      )}
                    >
                      <input
                        type="checkbox"
                        aria-label={t('page.row', { name: location.name })}
                        checked={selected.has(location.id)}
                        onChange={(event) => toggle(location.id, event.target.checked)}
                        className="h-5 w-5 shrink-0 rounded border-zinc-300"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-zinc-900">{location.name}</span>
                        {location.address ? <span className="block truncate text-xs text-zinc-500">{location.address}</span> : null}
                      </span>
                      <span className="shrink-0">
                        {location.assignee ? (
                          <AssigneeBadge assignee={location.assignee} mine={Boolean(location.assigned_to_me)} className="max-w-[9rem]" />
                        ) : inactiveIds.has(location.id) ? (
                          <span className="text-xs text-amber-700">{t('page.inactiveWarning')}</span>
                        ) : (
                          <span className="text-xs text-zinc-400">{t('badge.unassigned')}</span>
                        )}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}

      {selectedIds.length > 0 ? (
        <div
          role="region"
          aria-label={t('page.assignTo')}
          data-testid="assign-bar"
          className="fixed inset-x-3 bottom-20 z-40 space-y-2 rounded-xl border border-zinc-200 bg-white px-3 py-3 shadow-lg sm:inset-x-auto sm:bottom-6 sm:right-24 sm:w-[28rem]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-zinc-700" aria-live="polite" data-testid="assign-selected">
              {t('page.selected', { count: selectedIds.length })}
            </span>
            <Button size="sm" variant="ghost" className="min-h-9 gap-1" data-testid="assign-clear" onClick={() => setSelected(new Set())}>
              <X className="h-4 w-4" />
              {t('page.clearSelection')}
            </Button>
          </div>
          <div className="flex gap-2">
            <select
              data-testid="assign-target"
              aria-label={t('page.assignTo')}
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              className="h-11 min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 text-sm text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              <option value="">{t('page.choosePerson')}</option>
              {(data?.assignees ?? []).map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
            <Button className="min-h-11" data-testid="assign-apply" disabled={saving || !target} onClick={() => void apply(Number(target))}>
              {t('page.assign')}
            </Button>
          </div>
          <Button variant="outline" className="min-h-11 w-full" data-testid="assign-remove" disabled={saving} onClick={() => void apply(null)}>
            {t('page.unassign')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

export default Assignments
