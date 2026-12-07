import { useCallback, useEffect, useState } from 'react'

import useAuthStore from '../store/authStore'
import { draftBelongsTo, type DraftRecord } from '../lib/drafts/draftCore'
import { draftStorage } from '../lib/drafts/draftStorage'

/** The drafts of the signed-in account on this device (newest first), kept fresh across tabs. Never throws; empty when storage is unavailable. */
export function useDrafts() {
  const user = useAuthStore((state) => state.user)
  const [items, setItems] = useState<DraftRecord[]>([])
  const [loaded, setLoaded] = useState(false)

  const reload = useCallback(async () => {
    if (!user || !draftStorage.available()) {
      setItems([])
      setLoaded(true)
      return
    }
    try {
      const owner = { userId: user.id, companyId: user.company_id ?? null }
      const list = await draftStorage.list(owner)
      setItems(list.filter((record) => draftBelongsTo(record, owner)))
    } catch (error) {
      console.error('[draft] could not list', error)
      setItems([])
    }
    setLoaded(true)
  }, [user])

  useEffect(() => {
    // the first read must not run synchronously inside the effect body (react-hooks/set-state-in-effect)
    const first = window.setTimeout(() => void reload(), 0)
    const unsubscribe = draftStorage.subscribe(() => void reload())
    const onVisible = () => {
      if (document.visibilityState === 'visible') void reload()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearTimeout(first)
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [reload])

  return { items, count: items.length, loaded, reload }
}

export const useDraftCount = () => useDrafts().count
