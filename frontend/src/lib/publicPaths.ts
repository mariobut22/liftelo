// Pages that must stay reachable without a session (invitation link, password reset, e-mail confirmation, public share, ...).
// A 401 from the background session check (/api/login/check) must NOT bounce visitors away from these pages.
const PUBLIC_PATHS = ['/login', '/register', '/activate', '/accept-invite', '/reset-password', '/verify-email']

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.includes(pathname) || pathname.startsWith('/s/')
}
