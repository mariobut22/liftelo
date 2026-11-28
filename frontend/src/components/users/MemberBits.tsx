import { useTranslation } from 'react-i18next'

import { Badge } from '../ui/badge'
import { roleLabel } from '../../lib/statusLabels'
import { formatAgeAgo, formatDateTime } from '../../lib/relativeTime'
import type { CompanyMember, CompanyUserRole, CompanyUserStatus } from '../../types/company-user'

const roleBadgeClass = (role: CompanyUserRole) => {
  switch (role) {
    case 'admin':
      return 'border border-purple-200 bg-purple-100 text-purple-700'
    case 'technician':
      return 'border border-blue-200 bg-blue-100 text-blue-700'
    default:
      return 'border border-zinc-200 bg-zinc-100 text-zinc-600'
  }
}

const statusBadgeClass = (status: CompanyUserStatus) => {
  switch (status) {
    case 'active':
      return 'border border-emerald-200 bg-emerald-100 text-emerald-700'
    case 'invited':
      return 'border border-sky-200 bg-sky-100 text-sky-700'
    default:
      return 'border border-amber-200 bg-amber-100 text-amber-700'
  }
}

export function RoleBadge({ role }: { role: CompanyUserRole }) {
  const { t } = useTranslation('users')
  return <Badge className={roleBadgeClass(role)}>{roleLabel(t, role)}</Badge>
}

export function StatusBadge({ status }: { status: CompanyUserStatus }) {
  const { t } = useTranslation('users')
  return <Badge className={statusBadgeClass(status)}>{t(`members.status.${status}`)}</Badge>
}

/** "Online" (green dot, activity in the last ~5 minutes) or "Last seen 3 hours ago", plus the last sign-in time. */
export function ActivityLine({ member, showLogin = true }: { member: CompanyMember; showLogin?: boolean }) {
  const { t } = useTranslation('users')
  if (member.erased || member.status === 'invited') return null

  let seen: React.ReactNode
  if (member.online) {
    seen = (
      <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700" data-testid={`member-online-${member.id}`}>
        <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
        {t('members.online')}
      </span>
    )
  } else if (member.last_seen_seconds_ago === null) {
    seen = <span className="text-zinc-500">{t('members.neverSeen')}</span>
  } else {
    const ago = formatAgeAgo(member.last_seen_seconds_ago) ?? t('members.justNow')
    seen = <span className="text-zinc-600">{t('members.lastSeen', { when: ago })}</span>
  }

  return (
    <div className="space-y-0.5 text-xs">
      <div>{seen}</div>
      {showLogin ? (
        <div className="text-zinc-500">
          {member.last_login_at ? t('members.lastLogin', { when: formatDateTime(member.last_login_at) }) : t('members.neverLoggedIn')}
        </div>
      ) : null}
    </div>
  )
}
