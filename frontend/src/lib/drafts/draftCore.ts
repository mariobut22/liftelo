import type { PhotoKind } from '../../types/intervention'

/*
 * Pure parts of the device-local draft scheme (no browser APIs): types, key, retention. A draft is a half-filled RMS or
 * intervention that lives only on this device (IndexedDB database "liftelo-drafts") until it is submitted.
 */

export type DraftKind = 'rms' | 'intervention'

/** drafts are bound to the account that wrote them: another user / company on a shared phone never sees them */
export type DraftOwner = { userId: number; companyId: number | null }

export type DraftPhoto = {
  /** local id of the photo row in the form */
  id: string
  clientRequestId: string
  /** already compressed by imagePipeline (1600 px JPEG), stored as a Blob (no base64 inflation) */
  blob: Blob
  kind: PhotoKind
  caption: string
  takenAt: string | null
  originalBytes: number
  finalBytes: number
}

/** completion hint shown on the draft card: done of total required steps (location, technician signature, client signature) */
export type DraftProgress = { done: number; total: number }

export type DraftRecord<T = unknown> = {
  /** primary key: `${kind}:${userId}:${companyId}:${id}` */
  key: string
  /** = client_request_id of the record the draft will become (idempotent retries) */
  id: string
  kind: DraftKind
  userId: number
  companyId: number | null
  createdAt: number
  /** last modification, epoch ms: drives "last edited ... ago" and the 60-day cleanup */
  updatedAt: number
  /** location name shown on the card ('' = not chosen yet) */
  title: string
  /** visit / intervention date (YYYY-MM-DD) */
  date: string | null
  progress: DraftProgress | null
  /** form-specific JSON-able state (see RmsDraftData / InterventionDraftData) */
  data: T
  photos: DraftPhoto[]
  /** true when the browser refused to store the photos (quota): the rest of the draft was kept */
  photosDropped?: boolean
  schema: 1
}

/** auto-delete drafts not modified for this long */
export const DRAFT_TTL_DAYS = 60
export const DRAFT_TTL_MS = DRAFT_TTL_DAYS * 24 * 60 * 60 * 1000
/** debounce of the background save */
export const DRAFT_SAVE_DELAY_MS = 1000

export const draftKey = (kind: DraftKind, owner: DraftOwner, id: string): string => `${kind}:${owner.userId}:${owner.companyId ?? 0}:${id}`

export const draftBelongsTo = (record: Pick<DraftRecord, 'userId' | 'companyId'>, owner: DraftOwner | null): boolean =>
  Boolean(owner) && record.userId === owner!.userId && (record.companyId ?? null) === (owner!.companyId ?? null)

export const isDraftExpired = (record: Pick<DraftRecord, 'updatedAt'>, now: number = Date.now()): boolean => now - record.updatedAt > DRAFT_TTL_MS

/** newest first */
export const orderDrafts = <T extends Pick<DraftRecord, 'updatedAt'>>(records: T[]): T[] => [...records].sort((a, b) => b.updatedAt - a.updatedAt)

/** QuotaExceededError has different names/codes across browsers */
export const isQuotaError = (error: unknown): boolean => {
  const e = error as { name?: string; code?: number } | null
  return Boolean(e) && (e!.name === 'QuotaExceededError' || e!.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e!.code === 22 || e!.code === 1014)
}
