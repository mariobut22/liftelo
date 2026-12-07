import { StorageError } from '../offline/idb'
import { draftBelongsTo, draftKey, isDraftExpired, orderDrafts, type DraftKind, type DraftOwner, type DraftRecord } from './draftCore'

/*
 * Storage layer of the draft scheme. Everything above (useFormDraft, the Drafts list) talks to the DraftStorage INTERFACE only,
 * so a server-side implementation (phase 2, cross-device) can replace the IndexedDB adapter without touching the forms.
 * Every method may reject (storage unavailable, quota); callers must catch and keep working.
 */
export interface DraftStorage {
  available(): boolean
  list(owner: DraftOwner): Promise<DraftRecord[]>
  get(owner: DraftOwner, kind: DraftKind, id: string): Promise<DraftRecord | undefined>
  /** a single atomic write: two tabs writing the same draft = last write wins, never a half-merged record */
  put(record: DraftRecord): Promise<void>
  remove(owner: DraftOwner, kind: DraftKind, id: string): Promise<void>
  /** deletes drafts of ALL accounts on this device that were not modified for 60 days; resolves with how many */
  purgeExpired(now?: number): Promise<number>
  /** called after every change (this tab and, via BroadcastChannel, other tabs) */
  subscribe(listener: () => void): () => void
}

export const DRAFT_DB_NAME = 'liftelo-drafts'
const DB_VERSION = 1
const STORE = 'drafts'
const CHANNEL = 'liftelo-drafts'

const listeners = new Set<() => void>()
let channel: BroadcastChannel | null = null
try {
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL)
    channel.onmessage = () => listeners.forEach((listener) => listener())
  }
} catch {
  channel = null
}

const notifyChanged = () => {
  listeners.forEach((listener) => listener())
  try {
    channel?.postMessage('changed')
  } catch {
    // closed channel: ignore
  }
}

let dbPromise: Promise<IDBDatabase> | null = null

const idbSupported = (): boolean => {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (!idbSupported()) {
      reject(new StorageError('indexeddb_unavailable'))
      return
    }
    const request = indexedDB.open(DRAFT_DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' })
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => {
        db.close()
        dbPromise = null
      }
      resolve(db)
    }
    request.onerror = () => reject(request.error ?? new StorageError('indexeddb_open_failed'))
    request.onblocked = () => reject(new StorageError('indexeddb_blocked'))
  }).catch((error) => {
    dbPromise = null // allow a later retry
    throw error
  })
  return dbPromise
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb()
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode)
    const request = work(tx.objectStore(STORE))
    let result: T
    request.onsuccess = () => {
      result = request.result
    }
    // resolve only when the transaction is durable (a quota failure surfaces as an abort)
    tx.oncomplete = () => resolve(result)
    tx.onerror = () => reject(tx.error ?? request.error ?? new StorageError('indexeddb_tx_failed'))
    tx.onabort = () => reject(tx.error ?? new StorageError('indexeddb_tx_aborted'))
  })
}

export const idbDraftStorage: DraftStorage = {
  available: idbSupported,

  async list(owner) {
    const all = await run<DraftRecord[]>('readonly', (s) => s.getAll())
    return orderDrafts(all.filter((record) => draftBelongsTo(record, owner)))
  },

  get(owner, kind, id) {
    return run<DraftRecord | undefined>('readonly', (s) => s.get(draftKey(kind, owner, id)))
  },

  async put(record) {
    await run('readwrite', (s) => s.put(record))
    notifyChanged()
  },

  async remove(owner, kind, id) {
    await run('readwrite', (s) => s.delete(draftKey(kind, owner, id)))
    notifyChanged()
  },

  async purgeExpired(now = Date.now()) {
    const all = await run<DraftRecord[]>('readonly', (s) => s.getAll())
    const expired = all.filter((record) => isDraftExpired(record, now))
    for (const record of expired) await run('readwrite', (s) => s.delete(record.key))
    if (expired.length > 0) notifyChanged()
    return expired.length
  },

  subscribe(listener) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
}

/** the storage the app uses; replace this one export to move drafts to the server later */
export const draftStorage: DraftStorage = idbDraftStorage
