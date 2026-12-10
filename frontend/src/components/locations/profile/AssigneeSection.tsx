import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import AssigneeBadge from '../../assignments/AssigneeBadge'
import { useInvalidateAssignments, useLocationAssignments } from '../../../hooks/queries/useLocationAssignments'
import { ApiError, setLocationAssignee } from '../../../services/api'
import type { LocationAssignee } from '../../../types/location'
import { Section } from './ProfileParts'

/**
 * "Responsible technician" of a location (Info tab). Admin: select of active technicians + admins ("Not assigned" = none),
 * saves immediately. Everyone else: read-only badge. Hidden when the server has no assignments feature.
 */
function AssigneeSection({
  locationId,
  assignee,
  assignedToMe,
  isAdmin,
}: {
  locationId: number
  assignee: LocationAssignee | null | undefined
  assignedToMe: boolean | undefined
  isAdmin: boolean
}) {
  const { t } = useTranslation('assignments')
  const { data, available } = useLocationAssignments()
  const invalidate = useInvalidateAssignments()
  const [saving, setSaving] = useState(false)
  if (!available || data?.role === 'viewer') return null

  const current = assignee?.id ?? null
  const staleRow = data?.assignments?.find((row) => row.location_id === locationId && row.assignee_active === false)

  const onChange = async (value: string) => {
    const userId = value === '' ? null : Number(value)
    if (userId === current) return
    setSaving(true)
    try {
      await setLocationAssignee(locationId, userId)
      await invalidate()
      toast.success(userId === null ? t('field.removed') : t('field.saved'))
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : t('field.saveError'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Section title={t('field.title')} testId="assignee-section">
      {isAdmin ? (
        <div className="space-y-2">
          <label htmlFor="location-assignee" className="sr-only">
            {t('field.label')}
          </label>
          <select
            id="location-assignee"
            data-testid="assignee-select"
            value={current ?? ''}
            disabled={saving}
            onChange={(event) => void onChange(event.target.value)}
            className="h-11 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm text-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
          >
            <option value="">{t('field.none')}</option>
            {(data?.assignees ?? []).map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
          {staleRow ? (
            <p data-testid="assignee-inactive" className="text-xs text-amber-700">
              {t('field.inactive')}
            </p>
          ) : null}
          <p className="text-xs text-zinc-500">{t('field.help')}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {assignee ? <AssigneeBadge assignee={assignee} mine={Boolean(assignedToMe)} /> : <p className="text-sm text-zinc-600">{t('field.none')}</p>}
          <p className="text-xs text-zinc-500">{t('field.readonlyHelp')}</p>
        </div>
      )}
    </Section>
  )
}

export default AssigneeSection
