import { useMemo, useState } from 'react'
import { Download, ShieldCheck } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import EmptyState from '../components/ui/empty-state'
import ResetFiltersButton from '../components/ui/reset-filters-button'
import { ListSkeleton } from '../components/ui/skeletons'
import WarrantyBadge from '../components/warranties/WarrantyBadge'
import usePersistedListState, { useSavedListState } from '../hooks/usePersistedListState'
import useLocations from '../hooks/queries/useLocations'
import { useWarranties } from '../hooks/queries/useWarranties'
import { downloadWarrantiesCsv, durationText, formatYmd } from '../lib/warranties'
import type { WarrantiesQuery, WarrantyFilter } from '../services/api'
import { unitOptionLabel } from '../lib/units'

const STATES: WarrantyFilter[] = ['all', 'active', 'expiring', 'expired']
const WITHIN: Array<0 | 30 | 60 | 90> = [0, 30, 60, 90]

const selectClass = 'h-11 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm text-zinc-700 sm:w-auto'

interface WarrantiesListState {
  state: WarrantyFilter
  locationId: number | ''
  within: 0 | 30 | 60 | 90
}

/** Global warranties page (/dashboard/warranties): every role may read; filters are remembered per user; CSV export of the filtered list. */
function Warranties() {
  const { t, i18n } = useTranslation('warranties')
  const [params, setParams] = useSearchParams()
  const { data: locations } = useLocations()
  const saved = useSavedListState<WarrantiesListState>('warranties', ['state', 'location', 'within'])
  const [state, setState] = useState<WarrantyFilter>(() => {
    const fromUrl = params.get('state') as WarrantyFilter | null
    if (fromUrl && STATES.includes(fromUrl)) return fromUrl
    return STATES.includes(saved.state as WarrantyFilter) ? (saved.state as WarrantyFilter) : 'all'
  })
  const [locationId, setLocationId] = useState<number | ''>(() => {
    if (params.get('location')) return Number(params.get('location')) || ''
    return typeof saved.locationId === 'number' ? saved.locationId : ''
  })
  const [within, setWithin] = useState<0 | 30 | 60 | 90>(() => {
    const fromUrl = Number(params.get('within'))
    if (params.has('within') && WITHIN.includes(fromUrl as 30)) return fromUrl as 30
    return WITHIN.includes(saved.within as 30) ? (saved.within as 30) : 0
  })
  const { isActive: filtersActive } = usePersistedListState<WarrantiesListState>({
    page: 'warranties',
    current: { state, locationId, within },
    defaults: { state: 'all', locationId: '', within: 0 },
  })

  const query = useMemo<WarrantiesQuery>(() => {
    const q: WarrantiesQuery = { state }
    if (locationId) q.location_id = locationId
    if (within) q.expiring_within_days = within
    return q
  }, [state, locationId, within])
  const { data, isLoading, error } = useWarranties(query)
  const items = data?.items ?? []

  const resetFilters = () => {
    setState('all')
    setLocationId('')
    setWithin(0)
    const next = new URLSearchParams(params)
    for (const key of ['state', 'location', 'within']) next.delete(key)
    setParams(next, { replace: true })
  }

  return (
    <div className="space-y-4 sm:space-y-6" data-testid="warranties-page">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold text-zinc-900 sm:text-3xl">{t('page.title')}</h1>
        <p className="text-sm text-zinc-500">{t('page.subtitle')}</p>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center" data-testid="warranties-filters">
        <select aria-label={t('filters.state')} data-testid="filter-state" value={state} onChange={(event) => setState(event.target.value as WarrantyFilter)} className={selectClass}>
          {STATES.map((value) => (
            <option key={value} value={value}>
              {value === 'all' ? t('filters.allStates') : t(`state.${value === 'expiring' ? 'expiring_soon' : value}`)}
            </option>
          ))}
        </select>
        <select
          aria-label={t('filters.location')}
          data-testid="filter-location"
          value={locationId}
          onChange={(event) => setLocationId(event.target.value ? Number(event.target.value) : '')}
          className={selectClass}
        >
          <option value="">{t('filters.allLocations')}</option>
          {(locations ?? []).map((location) => (
            <option key={location.id} value={location.id}>
              {location.name}
            </option>
          ))}
        </select>
        <select
          aria-label={t('filters.within')}
          data-testid="filter-within"
          value={within}
          onChange={(event) => setWithin(Number(event.target.value) as 0 | 30 | 60 | 90)}
          className={selectClass}
        >
          {WITHIN.map((value) => (
            <option key={value} value={value}>
              {value === 0 ? `${t('filters.within')}: ${t('filters.anyTime')}` : `${t('filters.within')} ${t(`filters.within${value}`)}`}
            </option>
          ))}
        </select>
        <ResetFiltersButton active={filtersActive} onReset={resetFilters} className="h-11 gap-2" />
        <Button type="button" variant="secondary" className="h-11 gap-2" disabled={items.length === 0} data-testid="export-warranties" onClick={() => downloadWarrantiesCsv(t, items)}>
          <Download className="h-4 w-4" aria-hidden />
          {t('filters.exportCsv')}
        </Button>
        <span className="text-sm text-zinc-500 sm:ml-auto" data-testid="warranties-total">
          {t('page.total', { count: items.length })}
        </span>
      </div>

      {error ? (
        <Card className="rounded-2xl border border-rose-200 bg-rose-50/70 p-4 text-sm text-rose-600">
          {error instanceof Error ? error.message : t('page.loadFailed')}
        </Card>
      ) : null}

      {isLoading ? <ListSkeleton rows={3} className="grid gap-3 lg:grid-cols-2" /> : null}

      {!isLoading && !error && items.length === 0 ? (
        <div data-testid="warranties-empty">
          <EmptyState
            icon={ShieldCheck}
            title={filtersActive ? t('empty.filtered') : t('empty.none')}
            description={filtersActive ? t('empty.filteredHint') : t('empty.noneHint')}
            action={filtersActive ? <ResetFiltersButton active onReset={resetFilters} /> : undefined}
          />
        </div>
      ) : null}

      {items.length > 0 ? (
        <ul className="grid gap-3 lg:grid-cols-2" data-testid="warranties-list">
          {items.map((warranty) => (
            <li key={warranty.id}>
              <Link
                to={`/dashboard/locations/${warranty.location_id}#warranties`}
                data-testid="warranty-item"
                data-warranty-id={warranty.id}
                data-state={warranty.state}
                className="block space-y-1.5 rounded-xl border border-zinc-200 bg-white p-4 shadow-sm transition-colors hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="min-w-0 break-words text-sm font-semibold text-zinc-900">{warranty.title}</p>
                  <WarrantyBadge warranty={warranty} />
                </div>
                <p className="break-words text-xs text-zinc-600">{[warranty.location_name, unitOptionLabel(t, { label: warranty.elevator_label, unit_type: warranty.unit_type })].filter(Boolean).join(' · ')}</p>
                <p className="text-xs text-zinc-500">
                  {t('row.installed', { date: formatYmd(warranty.installed_on, i18n.language) })} · {durationText(t, warranty.duration_months)} ·{' '}
                  {t('row.until', { date: formatYmd(warranty.end_date, i18n.language) })}
                </p>
                {warranty.supplier || warranty.document_ref ? (
                  <p className="break-words text-xs text-zinc-500">
                    {[warranty.supplier ? t('row.supplier', { value: warranty.supplier }) : null, warranty.document_ref ? t('row.document', { value: warranty.document_ref }) : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export default Warranties
