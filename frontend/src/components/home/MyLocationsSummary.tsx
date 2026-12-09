import { ChevronRight, MapPin } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { useRmsDeadlines } from '../../hooks/queries/useRmsDeadlines'

/**
 * Home: one line "N locations are assigned to you" (link to the Locations list filtered to mine) and an empty state when the
 * company uses assignments (someone has locations) but nothing is assigned to the caller. Hidden when the server has no
 * assignments feature, for viewers, and when nobody has any assignment (feature not in use). Data: GET /api/rms/deadlines.
 */
function MyLocationsSummary() {
  const { t } = useTranslation('assignments')
  const { data } = useRmsDeadlines()

  if (!data || !data.assignments_available || !data.mine) return null
  const count = data.mine.assigned_count

  if (count > 0) {
    return (
      <Link
        to="/dashboard/locations?assignee=mine"
        data-testid="my-locations-summary"
        className="flex min-h-11 items-center gap-3 rounded-2xl border border-sky-300 bg-sky-50 px-4 py-3 text-sm font-semibold text-sky-900 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      >
        <MapPin className="h-5 w-5 shrink-0 text-sky-600" aria-hidden />
        <span className="min-w-0 flex-1">{t('home.mineCount', { count })}</span>
        <span className="sr-only">{t('home.open')}</span>
        <ChevronRight className="h-4 w-4 shrink-0 text-sky-500" aria-hidden />
      </Link>
    )
  }

  const companyUsesAssignments = [...data.missing_locations, ...data.overdue_locations].some((location) => location.assignee)
  if (!companyUsesAssignments) return null
  return (
    <div data-testid="my-locations-empty" className="flex items-start gap-3 rounded-2xl border border-zinc-200 bg-white px-4 py-3 shadow-sm">
      <MapPin className="mt-0.5 h-5 w-5 shrink-0 text-zinc-400" aria-hidden />
      <div className="min-w-0">
        <p className="text-sm font-semibold text-zinc-900">{t('home.emptyTitle')}</p>
        <p className="text-sm text-zinc-600">{t('home.emptyHint')}</p>
      </div>
    </div>
  )
}

export default MyLocationsSummary
