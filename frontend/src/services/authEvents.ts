import useAuthStore from '../store/authStore'
import { isPublicPath } from '../lib/publicPaths'

export function onUnauthorized() {
  const { logout } = useAuthStore.getState()
  logout()

  if (!isPublicPath(window.location.pathname)) {
    window.location.href = '/login'
  }
}
