import useAuthStore from '../store/authStore'
import { RMS_STATUS } from './rmsStatus'

/** Fixed categories of a finding (stored as these strings; shown through findings:category.<value>). */
export const FINDING_CATEGORIES = [
  'doors',
  'car',
  'ropes_suspension',
  'drive_machine',
  'controller',
  'safety_devices',
  'shaft_pit',
  'intercom_emergency',
  'other',
] as const
export type FindingCategory = (typeof FINDING_CATEGORIES)[number]

export type FindingSeverity = 'out_of_service' | 'in_service' | 'recommendation'
export type FindingState = 'open' | 'waiting_part' | 'in_progress' | 'resolved'
export type FindingEventType = 'opened' | 'status_changed' | 'comment' | 'parts_ordered' | 'resolved' | 'reopened' | 'work_order_created'

/** A repair status (either of the two "Potreban popravak" values) is what makes the "What is wrong?" form appear. */
export const isRepairStatus = (status: string | null | undefined): boolean =>
  status === RMS_STATUS.repairInService || status === RMS_STATUS.repairOutOfService

/** An additional fault (2nd, 3rd, ...) of the same elevator in the same RMS / intervention. */
export interface ExtraFindingDraft {
  description: string
  category: string
  needs_part: boolean
  part_note: string
}

export const emptyExtraFinding = (): ExtraFindingDraft => ({ description: '', category: 'other', needs_part: false, part_note: '' })

/** Per-elevator draft kept inside the RMS / intervention form values. Fault #1 is the flat `finding_*` fields. */
export interface FindingDraft {
  finding_description: string
  finding_category: string
  finding_needs_part: boolean
  finding_part_note: string
  /** The elevator already has this fault open: do not add a new one for it (fault #1 only) */
  finding_skip: boolean
  /** Further faults of the same elevator ("+ Add another fault"); fault #1 cannot be removed, these can */
  finding_extra?: ExtraFindingDraft[]
}

export const emptyFindingDraft = (): FindingDraft => ({
  finding_description: '',
  finding_category: 'other',
  finding_needs_part: false,
  finding_part_note: '',
  finding_skip: false,
  finding_extra: [],
})

export interface FindingRequestEntry {
  elevator_label: string
  description: string
  category: string
  needs_part: boolean
  part_note?: string
}

const toEntry = (elevatorLabel: string, description: string, category: string, needsPart: boolean, partNote: string): FindingRequestEntry => ({
  elevator_label: elevatorLabel,
  description: description.trim(),
  category: category || 'other',
  needs_part: needsPart,
  ...(needsPart && partNote.trim() ? { part_note: partNote.trim() } : {}),
})

/** The `findings` array sent with an RMS / intervention request: only elevators with a repair status; fault #1 first, then the extras. */
export const buildFindingEntries = (
  items: Array<{ elevator_label: string; status?: string | null } & Partial<FindingDraft>>
): FindingRequestEntry[] =>
  items
    .filter((item) => isRepairStatus(item.status))
    .flatMap((item) => [
      ...(item.finding_skip
        ? []
        : [toEntry(item.elevator_label, item.finding_description ?? '', item.finding_category ?? '', Boolean(item.finding_needs_part), item.finding_part_note ?? '')]),
      ...(item.finding_extra ?? []).map((extra) => toEntry(item.elevator_label, extra.description ?? '', extra.category, Boolean(extra.needs_part), extra.part_note ?? '')),
    ])

/** Labels of repair-status elevators that still have a fault (any of them) without a description (blocks submit). */
export const missingFindingDescriptions = (
  items: Array<{ elevator_label: string; status?: string | null; finding_description?: string; finding_skip?: boolean; finding_extra?: Array<{ description?: string }> }>
): string[] =>
  items
    .filter(
      (item) =>
        isRepairStatus(item.status) &&
        ((!item.finding_skip && !(item.finding_description ?? '').trim()) || (item.finding_extra ?? []).some((extra) => !(extra.description ?? '').trim()))
    )
    .map((item) => item.elevator_label)

export type FindingsRole = 'admin' | 'technician' | 'viewer'

/** Role of the signed-in user in the active company (superadmin counts as admin). */
export const useFindingsRole = (): FindingsRole => {
  const user = useAuthStore((state) => state.user)
  const companies = useAuthStore((state) => state.companies)
  const isAdmin = useAuthStore((state) => state.isAdmin())
  if (isAdmin) return 'admin'
  const activeCompanyId = user?.company_id ?? companies[0]?.id
  const role = companies.find((company) => company.id === activeCompanyId)?.role
  if (role === 'viewer') return 'viewer'
  return 'technician'
}

/** Per-location badge data: red when anything is out of service, amber otherwise. */
export const faultTone = (summary: { out_of_service: number } | null | undefined): 'red' | 'amber' =>
  summary && summary.out_of_service > 0 ? 'red' : 'amber'

/** Sort weight for the locations list: out-of-service first (by count), then the other open faults. */
export const faultSortWeight = (summary: { open: number; out_of_service: number } | null | undefined): number =>
  summary ? summary.out_of_service * 1000 + summary.open : 0
