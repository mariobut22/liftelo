import { useTranslation } from 'react-i18next'

import { initialsOf } from '../../lib/assignments'
import { cn } from '../../lib/utils'
import type { LocationAssignee } from '../../types/location'

/**
 * Small "responsible technician" badge: initials circle + name. `mine` = highlighted (sky) and labelled "Mine".
 * Renders nothing for an unassigned location unless `showUnassigned` (then a quiet dash-style chip).
 */
function AssigneeBadge({
  assignee,
  mine = false,
  showUnassigned = false,
  compact = false,
  className,
}: {
  assignee?: LocationAssignee | null
  mine?: boolean
  showUnassigned?: boolean
  compact?: boolean
  className?: string
}) {
  const { t } = useTranslation('assignments')
  if (!assignee) {
    return showUnassigned ? (
      <span data-testid="assignee-badge" data-assignee="none" className={cn('text-xs text-zinc-400', className)}>
        {t('badge.unassigned')}
      </span>
    ) : null
  }
  return (
    <span
      data-testid="assignee-badge"
      data-assignee={assignee.id}
      data-mine={mine ? 'true' : 'false'}
      title={t('badge.responsible', { name: assignee.name })}
      className={cn(
        'inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border py-0.5 pl-0.5 pr-2.5 text-xs font-medium',
        mine ? 'border-sky-300 bg-sky-50 text-sky-800' : 'border-zinc-200 bg-zinc-50 text-zinc-700',
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold',
          mine ? 'bg-sky-600 text-white' : 'bg-zinc-200 text-zinc-700'
        )}
      >
        {initialsOf(assignee.name)}
      </span>
      {compact ? null : <span className="truncate">{mine ? t('badge.mine') : assignee.name}</span>}
    </span>
  )
}

export default AssigneeBadge
