import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'

import InterventionForm, { type InterventionDraftData } from '../components/interventions/InterventionForm'
import { Skeleton } from '../components/ui/skeleton'
import { useDraftRoute } from '../hooks/useDraftRoute'
import { readPreset } from '../lib/drafts/draftPaths'

/** /dashboard/interventions/new (?location=&elevator= presets) and /dashboard/interventions/new/:id (saved draft): the intervention form as a full page with autosaved draft. */
function InterventionFormPage() {
  const { t } = useTranslation('drafts')
  const [search] = useSearchParams()
  const preset = readPreset(search)
  const { instanceKey, loading, record, onCreated, leave } = useDraftRoute<InterventionDraftData>('intervention', '/dashboard/interventions')

  if (loading) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-3" data-testid="draft-loading" aria-busy="true" aria-label={t('loading')}>
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  }
  return (
    <InterventionForm
      key={instanceKey}
      draft={record}
      presetLocationId={preset.locationId}
      presetElevatorId={preset.elevatorId}
      onDraftCreated={onCreated}
      onLeave={leave}
    />
  )
}

export default InterventionFormPage
