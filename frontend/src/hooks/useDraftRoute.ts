import { useCallback, useEffect, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { toast } from 'sonner'
import i18n from '../i18n'

import { currentOwner } from '../lib/offline/enqueue'
import { DRAFTS_PATH, draftPath } from '../lib/drafts/draftPaths'
import type { DraftKind, DraftRecord } from '../lib/drafts/draftCore'
import { draftStorage } from '../lib/drafts/draftStorage'

const newToken = () => `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

type Instance = { token: string; routeKey: string }

/**
 * Route glue of a draft-backed form page (`.../new/:id?`): loads the saved draft for `:id`, moves a NEW form from
 * `/new` to `/new/:id` (replace, no remount, back button still leaves the form) once its first draft is written, and leaves the
 * page like a back button. `instanceKey` changes when the user opens another draft / a blank form, so the form remounts.
 */
export function useDraftRoute<T>(kind: DraftKind, fallbackPath: string) {
  const { id } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const routeKey = id ?? 'new'
  const [instance, setInstance] = useState<Instance>(() => ({ token: newToken(), routeKey }))
  const adopted = (location.state as { formInstance?: string } | null)?.formInstance === instance.token
  if (instance.routeKey !== routeKey) {
    // our own /new -> /draft/:id replace keeps the instance; any other route change starts a new instance
    setInstance({ token: adopted ? instance.token : newToken(), routeKey })
  }

  // the draft is loaded once per instance that was opened on /draft/:id
  const [loaded, setLoaded] = useState<{ token: string; record: DraftRecord<T> | null } | null>(null)
  const needsLoad = instance.routeKey !== 'new' && instance.routeKey === routeKey && !adopted
  const token = instance.token
  const draftId = instance.routeKey
  useEffect(() => {
    if (!needsLoad) return
    let cancelled = false
    const owner = currentOwner()
    const done = (record: DraftRecord<T> | null) => {
      if (!cancelled) setLoaded({ token, record })
    }
    if (!owner || !draftStorage.available()) {
      done(null)
      return () => {
        cancelled = true
      }
    }
    draftStorage
      .get(owner, kind, draftId)
      .then((record) => done((record as DraftRecord<T> | undefined) ?? null))
      .catch(() => done(null))
    return () => {
      cancelled = true
    }
  }, [needsLoad, token, draftId, kind])

  const loading = needsLoad && loaded?.token !== token
  const record = needsLoad && loaded?.token === token ? loaded.record : null
  const notFound = needsLoad && loaded?.token === token && loaded.record === null

  useEffect(() => {
    if (!notFound) return
    toast.error(i18n.t('drafts:toast.notFound'))
    navigate(DRAFTS_PATH, { replace: true })
  }, [notFound, navigate])

  const onCreated = useCallback(
    (newId: string) => {
      if (routeKey !== 'new') return
      navigate(draftPath(kind, newId), { replace: true, state: { formInstance: token } })
    },
    [kind, navigate, routeKey, token]
  )

  const leave = useCallback(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx > 0) navigate(-1)
    else navigate(fallbackPath, { replace: true })
  }, [navigate, fallbackPath])

  return { instanceKey: instance.token, loading, record, onCreated, leave }
}
