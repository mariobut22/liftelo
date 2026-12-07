import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import i18n from '../i18n'
import { currentOwner } from '../lib/offline/enqueue'
import { requestPersistentStorage } from '../lib/offline/outboxStore'
import { DRAFT_SAVE_DELAY_MS, draftKey, isQuotaError, type DraftKind, type DraftPhoto, type DraftProgress, type DraftRecord } from '../lib/drafts/draftCore'
import { draftStorage, type DraftStorage } from '../lib/drafts/draftStorage'

/** What a form hands to the draft layer each time something changed. */
export type DraftSnapshot<T> = {
  /** JSON-able form state; restored by the form itself */
  data: T
  photos: DraftPhoto[]
  /** location name for the card */
  title: string
  date: string | null
  progress: DraftProgress | null
  /** false = the form is still empty/untouched: no draft is created (an existing one is removed) */
  meaningful: boolean
}

/** idle = nothing saved yet; saved = in IndexedDB; photosDropped = saved but the browser had no room for the photos; unavailable = could not write at all */
export type DraftSaveStatus = 'idle' | 'saved' | 'photosDropped' | 'unavailable'

const fingerprint = <T,>(snap: DraftSnapshot<T>): string =>
  JSON.stringify([snap.data, snap.photos.map((p) => [p.id, p.kind, p.caption, p.finalBytes]), snap.title, snap.date, snap.progress, snap.meaningful])

type Options<T> = {
  kind: DraftKind
  /** id of the draft = client_request_id of the record (an existing draft keeps its id, a new one gets a fresh id) */
  draftId: string
  /** reads the CURRENT form state (called on every change and just before leaving) */
  collect: () => DraftSnapshot<T>
  /** set when the form was opened from a saved draft */
  existing?: { createdAt: number } | null
  /** called once, after the first successful write of a draft that did not exist before (e.g. to replace the /new URL) */
  onCreated?: (id: string) => void
  storage?: DraftStorage
}

/**
 * Device-local autosave for a create form. The form calls schedule() after every change; the draft is written to the storage
 * adapter 1 s later (debounced) and immediately when the page is hidden/closed/blurred or the form is left. Never throws: when
 * storage is unavailable the form keeps working and `status` becomes 'unavailable' (the form shows a small hint).
 * discard() = the record was accepted (server or outbox): stop saving and delete the draft. Call it ONLY after that.
 */
export function useFormDraft<T>({ kind, draftId, collect, existing, onCreated, storage = draftStorage }: Options<T>) {
  const [status, setStatus] = useState<DraftSaveStatus>('idle')
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const collectRef = useRef(collect)
  const onCreatedRef = useRef(onCreated)
  const pendingRef = useRef<DraftSnapshot<T> | null>(null)
  const timerRef = useRef<number | null>(null)
  const stoppedRef = useRef(false)
  const existsRef = useRef(Boolean(existing))
  const createdAtRef = useRef<number>(existing?.createdAt ?? Date.now())
  const chainRef = useRef<Promise<void>>(Promise.resolve())
  // fingerprint of what is stored (or was restored): a change event that leaves the form identical writes nothing and does not
  // move the "last modified" time (so only looking at a draft never extends its 60 days)
  const lastFpRef = useRef<string | null>(null)
  // a form opened from a saved draft stays disarmed until the draft is fully restored (markClean): an early snapshot (empty signature
  // pads, photos not back yet) must never overwrite the stored draft
  const armedRef = useRef(!existing)

  useEffect(() => {
    collectRef.current = collect
    onCreatedRef.current = onCreated
  })

  const persist = useCallback(
    async (snap: DraftSnapshot<T>) => {
      if (stoppedRef.current) return
      const owner = currentOwner()
      if (!owner) return
      if (!storage.available()) {
        setStatus('unavailable')
        return
      }
      try {
        if (!snap.meaningful) {
          if (existsRef.current) {
            await storage.remove(owner, kind, draftId)
            existsRef.current = false
            lastFpRef.current = null
            setStatus('idle')
            setSavedAt(null)
          }
          return
        }
        const record: DraftRecord<T> = {
          key: draftKey(kind, owner, draftId),
          id: draftId,
          kind,
          userId: owner.userId,
          companyId: owner.companyId,
          createdAt: createdAtRef.current,
          updatedAt: Date.now(),
          title: snap.title,
          date: snap.date,
          progress: snap.progress,
          data: snap.data,
          photos: snap.photos,
          schema: 1,
        }
        let dropped = false
        try {
          await storage.put(record as DraftRecord)
        } catch (error) {
          // no room: keep everything except the photos rather than losing the whole draft
          if (!isQuotaError(error) || snap.photos.length === 0) throw error
          await storage.put({ ...record, photos: [], photosDropped: true } as DraftRecord)
          dropped = true
        }
        const wasNew = !existsRef.current
        existsRef.current = true
        lastFpRef.current = fingerprint(snap)
        setStatus(dropped ? 'photosDropped' : 'saved')
        setSavedAt(Date.now())
        if (wasNew) {
          void requestPersistentStorage() // ask the browser not to evict the device storage (same call the offline outbox makes)
          onCreatedRef.current?.(draftId)
        }
      } catch (error) {
        console.error('[draft] could not save', error)
        setStatus('unavailable')
      }
    },
    [draftId, kind, storage]
  )

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const flush = useCallback((): Promise<void> => {
    clearTimer()
    if (stoppedRef.current || !armedRef.current) return chainRef.current
    const snap = pendingRef.current
    if (!snap) return chainRef.current
    pendingRef.current = null
    if (fingerprint(snap) === lastFpRef.current) return chainRef.current
    // writes run one after another, so an older snapshot can never overwrite a newer one
    chainRef.current = chainRef.current.then(() => persist(snap)).catch(() => undefined)
    return chainRef.current
  }, [persist])

  const schedule = useCallback(() => {
    if (stoppedRef.current || !armedRef.current) return
    try {
      pendingRef.current = collectRef.current()
    } catch (error) {
      console.error('[draft] could not read the form', error)
      return
    }
    if (fingerprint(pendingRef.current) === lastFpRef.current) {
      pendingRef.current = null
      clearTimer()
      return
    }
    clearTimer()
    timerRef.current = window.setTimeout(() => void flush(), DRAFT_SAVE_DELAY_MS)
  }, [flush])

  /** Call after a saved draft was restored into the form: the restored state counts as already saved. */
  const markClean = useCallback(() => {
    armedRef.current = true
    pendingRef.current = null
    clearTimer()
    try {
      lastFpRef.current = fingerprint(collectRef.current())
    } catch {
      lastFpRef.current = null
    }
  }, [])

  const discard = useCallback(async () => {
    stoppedRef.current = true
    clearTimer()
    pendingRef.current = null
    await chainRef.current
    const owner = currentOwner()
    if (!owner || !storage.available()) return
    try {
      await storage.remove(owner, kind, draftId)
      existsRef.current = false
    } catch (error) {
      console.error('[draft] could not delete', error)
    }
  }, [draftId, kind, storage])

  // background flush: tab hidden, page closed (pagehide also covers mobile app switching), window blur
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush()
    }
    const onFlush = () => void flush()
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onFlush)
    window.addEventListener('blur', onFlush)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onFlush)
      window.removeEventListener('blur', onFlush)
    }
  }, [flush])

  // leaving the form (back, navigation) never asks anything: flush and say that it was kept
  useEffect(
    () => () => {
      if (stoppedRef.current) return
      const pending = pendingRef.current
      const keeps = pending ? pending.meaningful : existsRef.current
      void flush()
      if (keeps) toast.success(i18n.t('drafts:toast.saved'), { id: 'draft-saved' })
    },
    [flush]
  )

  return { status, savedAt, schedule, flush, discard, markClean }
}
