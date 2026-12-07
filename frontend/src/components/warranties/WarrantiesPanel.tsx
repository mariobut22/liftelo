import { useMemo, useState } from 'react'
import { MoreHorizontal, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu'
import EmptyState from '../ui/empty-state'
import { ListSkeleton } from '../ui/skeletons'
import { Section } from '../locations/profile/ProfileParts'
import WarrantyBadge from './WarrantyBadge'
import WarrantyFormDialog from './WarrantyFormDialog'
import { useInvalidateWarranties, useWarranties } from '../../hooks/queries/useWarranties'
import { cn } from '../../lib/utils'
import { durationText, formatYmd } from '../../lib/warranties'
import { UnitTypeBadge } from '../units/UnitTypeBadge'
import { voidWarranty, type Warranty } from '../../services/api'

type ElevatorOption = { id: number; label: string; unit_type?: string | null }

type Props = {
  locationId: number
  elevators: ElevatorOption[]
  /** Non-removed warranties of the location (already loaded by the page for counts). */
  warranties: Warranty[]
  loading: boolean
  isAdmin: boolean
  /** Warranty to highlight (deep link from the reminder notification: ?warranty=ID). */
  highlightId?: number | null
}

function WarrantyRow({ warranty, isAdmin, highlight, onEdit, onRemove }: { warranty: Warranty; isAdmin: boolean; highlight: boolean; onEdit: () => void; onRemove: () => void }) {
  const { t, i18n } = useTranslation('warranties')
  const removed = Boolean(warranty.voided_at)
  const details = [
    t('row.installed', { date: formatYmd(warranty.installed_on, i18n.language) }),
    durationText(t, warranty.duration_months),
    t('row.until', { date: formatYmd(warranty.end_date, i18n.language) }),
  ]
  const extra = [
    warranty.supplier ? t('row.supplier', { value: warranty.supplier }) : null,
    warranty.document_ref ? t('row.document', { value: warranty.document_ref }) : null,
  ].filter(Boolean)
  return (
    <li
      data-testid="warranty-row"
      data-warranty-id={warranty.id}
      data-state={removed ? 'removed' : warranty.state}
      data-highlight={highlight ? 'true' : undefined}
      className={cn('rounded-lg border border-zinc-200 bg-zinc-50 p-3', highlight && 'ring-2 ring-sky-400', removed && 'opacity-60')}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1.5">
          <p className={cn('break-words text-sm font-semibold text-zinc-900', removed && 'line-through')}>{warranty.title}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <WarrantyBadge warranty={warranty} />
            {warranty.starts_in_future ? (
              <span className="text-xs text-zinc-500">{t('state.startsOn', { date: formatYmd(warranty.installed_on, i18n.language) })}</span>
            ) : null}
          </div>
          <p className="text-xs text-zinc-600">{details.join(' · ')}</p>
          {extra.length > 0 ? <p className="break-words text-xs text-zinc-500">{extra.join(' · ')}</p> : null}
          {warranty.notes ? <p className="whitespace-pre-line break-words text-xs text-zinc-500">{warranty.notes}</p> : null}
        </div>
        {isAdmin && !removed ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="h-11 w-11 shrink-0 p-0" aria-label={t('row.actions', { title: warranty.title })} data-testid="warranty-menu">
                <MoreHorizontal className="h-5 w-5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem className="min-h-11 gap-2" onSelect={onEdit} data-testid="warranty-edit">
                <Pencil className="h-4 w-4" />
                {t('row.edit')}
              </DropdownMenuItem>
              <DropdownMenuItem className="min-h-11 gap-2 text-rose-700" onSelect={onRemove} data-testid="warranty-remove">
                <Trash2 className="h-4 w-4" />
                {t('row.remove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </li>
  )
}

/** Warranties tab of the location profile: warranties grouped per elevator, state badges, admin add / edit / remove (void). */
function WarrantiesPanel({ locationId, elevators, warranties, loading, isAdmin, highlightId = null }: Props) {
  const { t } = useTranslation('warranties')
  const invalidate = useInvalidateWarranties()
  const [showRemoved, setShowRemoved] = useState(false)
  const [dialog, setDialog] = useState<{ warranty: Warranty | null } | null>(null)
  const withRemoved = useWarranties({ location_id: locationId, include_voided: true }, isAdmin && showRemoved)
  const items = useMemo(() => (isAdmin && showRemoved ? (withRemoved.data?.items ?? warranties) : warranties), [isAdmin, showRemoved, withRemoved.data, warranties])

  const groups = useMemo(() => {
    const known = new Set(elevators.map((elevator) => elevator.id))
    const list = elevators
      .map((elevator) => ({ key: String(elevator.id), label: elevator.label, unit_type: elevator.unit_type ?? null, items: items.filter((w) => w.elevator_id === elevator.id) }))
      .filter((group) => group.items.length > 0)
    const orphans = items.filter((w) => !known.has(w.elevator_id))
    if (orphans.length > 0) list.push({ key: 'removed', label: orphans[0].elevator_label || t('panel.removedElevator'), unit_type: null as string | null, items: orphans })
    return list
  }, [elevators, items, t])

  const remove = async (warranty: Warranty) => {
    if (!window.confirm(t('row.confirmRemove'))) return
    try {
      await voidWarranty(warranty.id)
      await invalidate()
      toast.success(t('form.removed'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('form.saveFailed'))
    }
  }

  const addButton = isAdmin && elevators.length > 0 ? (
    <Button size="sm" variant="secondary" className="min-h-9" data-testid="add-warranty" onClick={() => setDialog({ warranty: null })}>
      <Plus className="h-4 w-4" />
      {t('panel.add')}
    </Button>
  ) : null

  if (loading) return <ListSkeleton rows={2} />

  const toolbar = (
    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1">
      {isAdmin ? (
        <label className="flex min-h-9 items-center gap-2 text-xs text-zinc-600">
          <input type="checkbox" checked={showRemoved} onChange={(event) => setShowRemoved(event.target.checked)} className="h-4 w-4 rounded border-zinc-300" data-testid="show-removed-warranties" />
          {t('panel.showRemoved')}
        </label>
      ) : null}
      <Link to={`/dashboard/warranties?location=${locationId}`} className="inline-flex min-h-9 items-center text-xs font-medium text-zinc-600 underline-offset-2 hover:text-zinc-900 hover:underline">
        {t('panel.allWarranties')}
      </Link>
    </div>
  )

  return (
    <div className="space-y-4" data-testid="warranties-panel">
      {items.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title={t('empty.location')}
          description={elevators.length === 0 ? t('panel.noElevators') : isAdmin ? t('empty.locationHint') : t('empty.locationReadOnly')}
          action={addButton}
          testId="warranties-empty"
        />
      ) : (
        <Section title={t('panel.title')} action={addButton}>
          {toolbar}
          <div className="divide-y divide-zinc-100 [&>*]:py-4 first:[&>*]:pt-0 last:[&>*]:pb-0">
            {groups.map((group) => (
              <div key={group.key} className="space-y-2" data-testid="elevator-warranties" data-elevator={group.label}>
                <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-zinc-900">
                  {group.label}
                  <UnitTypeBadge unit={{ unit_type: group.unit_type }} />
                </h3>
                <ul className="space-y-2">
                  {group.items.map((warranty) => (
                    <WarrantyRow
                      key={warranty.id}
                      warranty={warranty}
                      isAdmin={isAdmin}
                      highlight={highlightId === warranty.id}
                      onEdit={() => setDialog({ warranty })}
                      onRemove={() => void remove(warranty)}
                    />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </Section>
      )}
      {isAdmin ? (
        <WarrantyFormDialog
          open={dialog !== null}
          onOpenChange={(open) => {
            if (!open) setDialog(null)
          }}
          locationId={locationId}
          elevators={elevators}
          warranty={dialog?.warranty ?? null}
        />
      ) : null}
    </div>
  )
}

export default WarrantiesPanel
