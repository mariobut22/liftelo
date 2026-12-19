import { useState } from 'react'

import useBetaMode from '../../hooks/useBetaMode'
import useAuthStore from '../../store/authStore'
import BetaInfoDialog from './BetaInfoDialog'

const keyFor = (userId: number | string) => `liftelo.beta-notice.seen.${userId}`

/** One-time notice on the first visit of Home (per user and browser). Not for superadmin, not when BETA_MODE is off. */
export default function BetaNotice() {
  const { beta, ready } = useBetaMode()
  const userId = useAuthStore((state) => state.user?.id)
  const isSuperadmin = useAuthStore((state) => state.isSuperadmin())
  const [closed, setClosed] = useState(false)
  if (!ready || !beta || isSuperadmin || !userId || closed) return null
  try {
    if (window.localStorage.getItem(keyFor(userId))) return null
  } catch {
    // storage unavailable: show once per page view
  }
  const close = () => {
    try {
      window.localStorage.setItem(keyFor(userId), '1')
    } catch {
      // ignore
    }
    setClosed(true)
  }
  return <BetaInfoDialog open onClose={close} />
}
