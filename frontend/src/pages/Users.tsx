import { Fragment, useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, UsersRound } from 'lucide-react'

import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import EmptyState from '../components/ui/empty-state'
import { Skeleton } from '../components/ui/skeleton'
import useAuthStore from '../store/authStore'
import { getCompanyMembers, inviteCompanyUser, resendCompanyInvitation, revokeCompanyInvitation } from '../services/api'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import useBillingCurrent from '../hooks/queries/useBillingCurrent'
import useMediaQuery from '../hooks/useMediaQuery'
import { ActivityLine, RoleBadge, StatusBadge } from '../components/users/MemberBits'
import { memberName } from '../components/users/memberName'
import MemberMenu from '../components/users/MemberMenu'
import { MemberMonthStats } from '../components/users/MonthStats'
import { useMemberActions } from '../components/users/useMemberActions'
import { formatDateTime } from '../lib/relativeTime'
import type { CompanyInvitation, CompanyMember } from '../types/company-user'

function Users() {
  const { t } = useTranslation('users')
  const navigate = useNavigate()
  const isAdmin = useAuthStore((state) => state.isAdmin())
  const activeCompanyId = useAuthStore((state) => state.user?.company_id)
  const queryClient = useQueryClient()
  const billingQuery = useBillingCurrent()
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<'admin' | 'technician' | 'viewer'>('technician')
  const [inviteLoading, setInviteLoading] = useState(false)
  const [inviteLink, setInviteLink] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const [revokeTarget, setRevokeTarget] = useState<CompanyInvitation | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [resendingId, setResendingId] = useState<number | null>(null)
  const resendInvite = async (inv: CompanyInvitation) => {
    setResendingId(inv.invitation_id)
    setInviteLink(null)
    try {
      const response = await resendCompanyInvitation(inv.invitation_id)
      if (response.invite_url && !response.email_sent) setInviteLink(response.invite_url)
      else toast.success(t('users.resendInviteDone', { email: inv.email }))
      await queryClient.invalidateQueries({ queryKey: ['company-users'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toast.inviteError'))
    } finally {
      setResendingId(null)
    }
  }
  // cards on phones, table from the md breakpoint up (only ONE of them is rendered)
  const isDesktop = useMediaQuery('(min-width: 768px)')
  const billing = billingQuery.data ?? null

  const membersQuery = useQuery({
    queryKey: ['company-users', activeCompanyId],
    queryFn: getCompanyMembers,
    enabled: isAdmin && Boolean(activeCompanyId),
  })
  const members = membersQuery.data?.members ?? []
  const invitations = membersQuery.data?.invitations ?? []
  const emailConfigured = membersQuery.data?.email_configured ?? false

  const actions = useMemberActions({ emailConfigured })

  const roleBlocked =
    (inviteRole === 'admin' && billing?.usage.can_add_admin === false) ||
    (inviteRole === 'technician' && billing?.usage.can_add_technician === false)
  const canInvite = !roleBlocked && inviteEmail.length > 0
  const limitText = (limit: number | null | undefined) => (limit === null || limit === undefined ? '∞' : String(limit))

  const toggle = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  if (!isAdmin) {
    return <Navigate to="/dashboard/home" replace />
  }

  const menuHandlers = (member: CompanyMember) => ({
    member,
    onOpen: (m: CompanyMember) => navigate(`/dashboard/users/${m.id}`),
    onEdit: (m: CompanyMember) => actions.open('edit', m),
    onDisable: (m: CompanyMember) => actions.open('disable', m),
    onEnable: (m: CompanyMember) => void actions.enable(m),
    onReset: (m: CompanyMember) => actions.open('reset', m),
    onSignOut: (m: CompanyMember) => actions.open('signOut', m),
    onRemove: (m: CompanyMember) => actions.open('remove', m),
  })

  const statsToggle = (member: CompanyMember) =>
    member.erased || member.status === 'invited' ? null : (
      <button
        type="button"
        className="inline-flex items-center gap-1 text-xs font-medium text-zinc-600 hover:text-zinc-900"
        aria-expanded={expanded.has(member.id)}
        onClick={() => toggle(member.id)}
        data-testid={`member-stats-toggle-${member.id}`}
      >
        {expanded.has(member.id) ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
        {expanded.has(member.id) ? t('members.stats.hide') : t('members.stats.show')}
      </button>
    )

  const identity = (member: CompanyMember) => (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="break-words font-medium text-zinc-900" data-testid={`member-name-${member.id}`}>
          {memberName(t, member)}
        </span>
        {member.is_self ? <Badge variant="outline">{t('members.you')}</Badge> : null}
        {member.is_last_admin ? <Badge className="border border-amber-200 bg-amber-50 text-amber-700">{t('members.lastAdminBadge')}</Badge> : null}
      </div>
      {member.email && member.email !== memberName(t, member) ? <div className="break-all text-xs text-zinc-500">{member.email}</div> : null}
    </div>
  )

  const invitationText = (inv: CompanyInvitation) => (inv.expires_at ? t('members.invitedExpires', { date: formatDateTime(inv.expires_at) }) : '')

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-zinc-900">{t('title')}</h1>
        <p className="text-sm text-zinc-500">{t('description')}</p>
      </div>

      <Card className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm sm:p-6">
        <div className="mb-4">
          <h2 className="text-lg font-semibold text-zinc-900">{t('invite.title')}</h2>
          <p className="text-sm text-zinc-500">{t('invite.description')}</p>
        </div>
        {billing ? (
          <div className="mb-4 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-600">
            {t('users:users.admins', { admins: billing.usage.admins })}{limitText(billing.usage.admin_limit)} {t('users:users.technicians', { technicians: billing.usage.technicians })}
            {limitText(billing.usage.technician_limit)} {t('users:users.pendingInvitations', { pending_invites: billing.usage.pending_invites })}
          </div>
        ) : null}
        <form
          className="grid gap-4 md:grid-cols-[1fr_180px_160px]"
          onSubmit={async (event) => {
            event.preventDefault()
            if (!activeCompanyId) return
            setInviteLoading(true)
            setInviteLink(null)
            try {
              const response = await inviteCompanyUser(activeCompanyId, { email: inviteEmail, role: inviteRole })
              if (response.mode === 'existing_user_added') {
                toast.success(t('users:users.existingUserWasAddedCompany'))
              } else if (response.mode === 'invite_already_pending') {
                toast.success(t('users:users.invitationEmailAlreadyExistsStill'))
              } else if (response.invite_url && !response.email_sent) {
                setInviteLink(response.invite_url)
              } else {
                toast.success(t('toast.inviteSuccess'))
              }
              setInviteEmail('')
              setInviteRole('technician')
              await queryClient.invalidateQueries({ queryKey: ['billing'] })
              await queryClient.invalidateQueries({ queryKey: ['company-users'] })
            } catch (err) {
              toast.error(err instanceof Error ? err.message : t('toast.inviteError'))
            } finally {
              setInviteLoading(false)
            }
          }}
        >
          <div className="space-y-2">
            <label className="text-sm font-medium text-zinc-700" htmlFor="invite-email">
              {t('invite.emailLabel')}
            </label>
            <input
              id="invite-email"
              type="email"
              value={inviteEmail}
              onChange={(event) => setInviteEmail(event.target.value)}
              className="w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm text-zinc-900"
              required
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium text-zinc-700" htmlFor="invite-role">
              {t('invite.roleLabel')}
            </label>
            <select
              id="invite-role"
              value={inviteRole}
              onChange={(event) => setInviteRole(event.target.value as 'admin' | 'technician' | 'viewer')}
              className="w-full rounded-xl border border-zinc-200 px-3 py-2 text-sm text-zinc-900"
            >
              <option value="admin">{t('invite.roleOptions.admin')}</option>
              <option value="technician">{t('invite.roleOptions.technician')}</option>
              <option value="viewer">{t('invite.roleOptions.viewer')}</option>
            </select>
          </div>
          <div className="flex items-end">
            <Button type="submit" className="w-full" disabled={inviteLoading || !canInvite}>
              {inviteLoading ? t('invite.submitting') : t('invite.submit')}
            </Button>
          </div>
        </form>
        <p className="mt-3 text-xs text-zinc-500">{t('users.inviteSpamHint')}</p>
        {inviteLink ? (
          <div className="mt-4 space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            <p>{t('users:users.inviteLinkNoEmail')}</p>
            <input readOnly value={inviteLink} onFocus={(event) => event.target.select()} className="w-full rounded-lg border border-amber-200 bg-white px-2 py-1 text-xs" />
            <button
              type="button"
              className="rounded-lg border border-amber-300 bg-white px-3 py-1 text-xs font-medium"
              onClick={() => {
                void navigator.clipboard?.writeText(inviteLink).then(() => toast.success(t('users:users.inviteLinkCopied')))
              }}
            >
              {t('users:users.inviteLinkCopy')}
            </button>
          </div>
        ) : null}
        {billing && roleBlocked ? (
          <p className="mt-3 text-xs text-amber-700">
            {inviteRole === 'admin' ? t('users:users.roleLimitReachedAdmin') : t('users:users.roleLimitReachedTechnician')}
          </p>
        ) : null}
      </Card>

      <Card className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm sm:p-6" data-testid="company-users-card">
        <div className="mb-4">
          <h2 className="text-lg font-semibold text-zinc-900">{t('company.title')}</h2>
          <p className="text-sm text-zinc-500">{t('company.description')}</p>
        </div>
        {membersQuery.isLoading ? (
          <div className="space-y-3 py-2" aria-busy="true" data-testid="users-skeleton">
            <span role="status" className="sr-only">
              {t('table.loading')}
            </span>
            {[0, 1, 2, 3].map((row) => (
              <Skeleton key={row} className="h-11 w-full rounded-lg" />
            ))}
          </div>
        ) : membersQuery.isError ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-600">
            {membersQuery.error instanceof Error ? membersQuery.error.message : t('errors.load')}
          </div>
        ) : members.length === 0 && invitations.length === 0 ? (
          <EmptyState compact icon={UsersRound} title={t('table.empty')} description={t('table.emptyHint')} />
        ) : (
          <>
            {/* mobile: cards */}
            {!isDesktop ? (
            <ul className="space-y-3" data-testid="members-cards">
              {members.map((member) => (
                <li key={member.id} className="rounded-xl border border-zinc-200 p-3" data-testid={`member-card-${member.id}`}>
                  <div className="flex items-start justify-between gap-2">
                    {identity(member)}
                    {member.erased ? <span className="text-xs text-zinc-400">{t('table.erased')}</span> : <MemberMenu {...menuHandlers(member)} />}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <RoleBadge role={member.role} />
                    <StatusBadge status={member.status} />
                  </div>
                  <div className="mt-2">
                    <ActivityLine member={member} />
                  </div>
                  <div className="mt-2">{statsToggle(member)}</div>
                  {expanded.has(member.id) ? (
                    <div className="mt-2">
                      <MemberMonthStats memberId={member.id} />
                    </div>
                  ) : null}
                </li>
              ))}
              {invitations.map((inv) => (
                <li key={`inv-${inv.invitation_id}`} className="rounded-xl border border-dashed border-zinc-300 p-3" data-testid={`invitation-card-${inv.invitation_id}`}>
                  <div className="break-all font-medium text-zinc-900">{inv.email}</div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <RoleBadge role={inv.role} />
                    <StatusBadge status="invited" />
                  </div>
                  <div className="mt-1 text-xs text-zinc-500">{invitationText(inv)}</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" className="max-sm:h-11" disabled={resendingId === inv.invitation_id} onClick={() => void resendInvite(inv)}>
                      {t('users.resendInvite')}
                    </Button>
                    <Button size="sm" variant="outline" className="max-sm:h-11" onClick={() => setRevokeTarget(inv)}>
                      {t('users.revokeInvite')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            ) : (
            <div data-testid="members-table">
              <table className="min-w-full text-left text-sm">
                <thead className="text-xs uppercase text-zinc-500">
                  <tr>
                    <th className="py-3 pr-4">{t('members.columns.user')}</th>
                    <th className="py-3 pr-4">{t('members.columns.role')}</th>
                    <th className="py-3 pr-4">{t('members.columns.status')}</th>
                    <th className="py-3 pr-4">{t('members.columns.activity')}</th>
                    <th className="py-3 text-right">{t('members.columns.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100">
                  {members.map((member) => (
                    <Fragment key={member.id}>
                      <tr data-testid={`member-row-${member.id}`}>
                        <td className="max-w-[18rem] py-3 pr-4 align-top">
                          {identity(member)}
                          <div className="mt-1">{statsToggle(member)}</div>
                        </td>
                        <td className="py-3 pr-4 align-top">
                          <RoleBadge role={member.role} />
                        </td>
                        <td className="py-3 pr-4 align-top">
                          <StatusBadge status={member.status} />
                        </td>
                        <td className="py-3 pr-4 align-top">
                          <ActivityLine member={member} />
                        </td>
                        <td className="py-3 text-right align-top">
                          {member.erased ? <span className="text-xs text-zinc-400">{t('table.erased')}</span> : <MemberMenu {...menuHandlers(member)} />}
                        </td>
                      </tr>
                      {expanded.has(member.id) ? (
                        <tr>
                          <td colSpan={5} className="pb-4 pr-4">
                            <div className="max-w-md">
                              <MemberMonthStats memberId={member.id} />
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  ))}
                  {invitations.map((inv) => (
                    <tr key={`inv-${inv.invitation_id}`} data-testid={`invitation-row-${inv.invitation_id}`}>
                      <td className="py-3 pr-4 font-medium text-zinc-900">
                        <span className="break-all">{inv.email}</span>
                        <div className="text-xs font-normal text-zinc-500">{invitationText(inv)}</div>
                      </td>
                      <td className="py-3 pr-4">
                        <RoleBadge role={inv.role} />
                      </td>
                      <td className="py-3 pr-4">
                        <StatusBadge status="invited" />
                      </td>
                      <td className="py-3 pr-4" />
                      <td className="py-3 text-right">
                        <div className="flex justify-end gap-2">
                          <Button size="sm" variant="outline" disabled={resendingId === inv.invitation_id} onClick={() => void resendInvite(inv)}>
                            {t('users.resendInvite')}
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => setRevokeTarget(inv)}>
                            {t('users.revokeInvite')}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            )}
          </>
        )}
      </Card>

      {actions.dialogs}

      <Dialog open={revokeTarget !== null} onOpenChange={(open) => (open ? undefined : setRevokeTarget(null))}>
        <DialogContent className="max-w-md">
          <div className="space-y-2 border-b border-zinc-200 px-6 py-4">
            <DialogTitle>{t('users.revokeInviteTitle')}</DialogTitle>
            <DialogDescription>{t('users.revokeInviteDescription', { email: revokeTarget?.email ?? '' })}</DialogDescription>
          </div>
          <div className="flex flex-row-reverse gap-2 px-6 py-4">
            <Button
              type="button"
              variant="destructive"
              className="max-sm:h-11 flex-1 sm:flex-none"
              disabled={revoking}
              onClick={async () => {
                if (!revokeTarget) return
                setRevoking(true)
                try {
                  await revokeCompanyInvitation(revokeTarget.invitation_id)
                  toast.success(t('users.revokeInviteDone'))
                  setRevokeTarget(null)
                  await queryClient.invalidateQueries({ queryKey: ['billing'] })
                  await queryClient.invalidateQueries({ queryKey: ['company-users'] })
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : t('toast.inviteError'))
                } finally {
                  setRevoking(false)
                }
              }}
            >
              {t('users.revokeInviteConfirm')}
            </Button>
            <Button type="button" variant="outline" className="max-sm:h-11 flex-1 sm:flex-none" onClick={() => setRevokeTarget(null)}>
              {t('common:actions.cancel')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default Users
