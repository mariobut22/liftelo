import { useEffect, useState } from 'react'

import { getLegalConfig } from '../services/api'

// BETA_MODE of the server (public config, no login needed). Looked up once per page load; a failed lookup counts as "not beta"
// (the server enforces everything anyway) and is retried the next time a page asks.
let cached: boolean | null = null
let inflight: Promise<boolean> | null = null

function loadBeta(): Promise<boolean> {
  if (cached !== null) return Promise.resolve(cached)
  if (!inflight) {
    inflight = getLegalConfig()
      .then((config) => {
        cached = config.beta === true
        return cached
      })
      .catch(() => false)
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

/** Is Liftelo running as a free beta (server env BETA_MODE, default on)? `ready` is false only during the first lookup. */
export default function useBetaMode(): { beta: boolean; ready: boolean } {
  const [state, setState] = useState<{ beta: boolean; ready: boolean }>({ beta: cached === true, ready: cached !== null })

  useEffect(() => {
    if (cached !== null) return undefined
    let active = true
    void loadBeta().then((beta) => {
      if (active) setState({ beta, ready: true })
    })
    return () => {
      active = false
    }
  }, [])

  return state
}
