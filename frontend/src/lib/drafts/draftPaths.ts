/**
 * Routes of the RMS / intervention form pages (they replaced the pop-up dialogs): `/dashboard/rms/new` = fresh form (presets as query
 * ?location=&elevator=), `/dashboard/rms/new/:id` = a saved draft (same for interventions). It is ONE route with an optional :id, so the
 * URL can get the draft id after the first autosave without remounting the form (a remount would drop the keyboard and the last keystrokes).
 */
export const DRAFTS_PATH = '/dashboard/drafts'

type Preset = { locationId?: number | null; elevatorId?: number | null } | undefined

const withPreset = (base: string, preset: Preset): string => {
  const params = new URLSearchParams()
  if (preset?.locationId) params.set('location', String(preset.locationId))
  if (preset?.locationId && preset?.elevatorId) params.set('elevator', String(preset.elevatorId))
  const query = params.toString()
  return query ? `${base}?${query}` : base
}

export const rmsNewPath = (preset?: Preset): string => withPreset('/dashboard/rms/new', preset)
export const rmsDraftPath = (id: string): string => `/dashboard/rms/new/${encodeURIComponent(id)}`
export const interventionNewPath = (preset?: Preset): string => withPreset('/dashboard/interventions/new', preset)
export const interventionDraftPath = (id: string): string => `/dashboard/interventions/new/${encodeURIComponent(id)}`
export const draftPath = (kind: 'rms' | 'intervention', id: string): string => (kind === 'rms' ? rmsDraftPath(id) : interventionDraftPath(id))

/** reads ?location= & ?elevator= of a /new page */
export const readPreset = (search: URLSearchParams): { locationId: number | null; elevatorId: number | null } => {
  const locationId = Number(search.get('location')) || null
  const elevatorId = locationId ? Number(search.get('elevator')) || null : null
  return { locationId, elevatorId }
}
