import { useState } from 'react'
import { Link, useParams, Navigate, useNavigate } from 'react-router-dom'
import { ClipboardList } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'

import { Card } from '../components/ui/card'
import { Button } from '../components/ui/button'
import { Skeleton } from '../components/ui/skeleton'
import useAuthStore from '../store/authStore'
import { getCompanyMember, resetUserPassword } from '../services/api'
import { getLocale } from '../i18n'
import { ActivityLine, RoleBadge, StatusBadge } from '../components/users/MemberBits'
import { memberName } from '../components/users/memberName'
import { MonthStatsView } from '../components/users/MonthStats'
import { useMemberActions } from '../components/users/useMemberActions'

const shortDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(getLocale()) : '')

function UserDetail() {
  const { t } = useTranslation('users')
  const { id } = useParams()
  const navigate = useNavigate()
  const isAdmin = useAuthStore((state) => state.isAdmin())

  const userId = Number(id)
  const { data, isLoading, error } = useQuery({
    queryKey: ['company-user', userId],
    queryFn: () => getCompanyMember(userId),
    enabled: isAdmin && Number.isFinite(userId),
  })
  const member = data?.member ?? null

  const actions = useMemberActions({
    emailConfigured: data?.email_configured ?? false,
    onRemoved: () => navigate('/dashboard/users'),
  })

  const [password, setPassword] = useState('')
  const [savingPassword, setSavingPassword] = useState(false)

  const setManualPassword = async () => {
    if (password.trim().length < 8) {
      toast.error(t('detail.resetPassword.errorTooShort'))
      return
    }
    setSavingPassword(true)
    try {
      await resetUserPassword(userId, password.trim())
      toast.success(t('detail.resetPassword.success'))
      setPassword('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('detail.resetPassword.error'))
    } finally {
      setSavingPassword(false)
    }
  }

  if (!isAdmin) {
    return <Navigate to="/dashboard/home" replace />
  }

  const canEdit = member ? member.can.edit_name || member.can.edit_role : false

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-900">{t('detail.title')}</h1>
          <p className="text-sm text-zinc-500">{t('detail.description')}</p>
        </div>
        <Button variant="secondary" onClick={() => navigate('/dashboard/users')}>
          {t('detail.back')}
        </Button>
      </div>

      {isLoading ? (
        <div className="space-y-3" aria-busy="true">
          <span role="status" className="sr-only">
            {t('detail.loading')}
          </span>
          <Skeleton className="h-28 w-full rounded-xl" />
          <Skeleton className="h-28 w-full rounded-xl" />
        </div>
      ) : null}

      {!isLoading && (error || !member) ? (
        <Card className="mx-auto w-full max-w-lg rounded-xl border border-zinc-200 p-6 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-zinc-100 text-zinc-500">
            <ClipboardList className="h-5 w-5" />
          </div>
          <h2 className="mt-4 text-lg font-semibold text-zinc-900">{t('detail.errorTitle')}</h2>
          <p className="mt-2 text-sm text-zinc-500">{error instanceof Error ? error.message : t('detail.errorDescription')}</p>
        </Card>
      ) : null}

      {!isLoading && !error && member && data ? (
        <div className="grid gap-6 lg:grid-cols-[1.2fr,0.8fr]">
          <div className="space-y-6">
            <Card className="rounded-xl border border-zinc-200 p-4 shadow-sm sm:p-6" data-testid="member-profile">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('detail.labels.name')}</p>
                  <p className="break-words text-sm font-semibold text-zinc-900">{memberName(t, member)}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('detail.labels.email')}</p>
                  <p className="break-all text-sm text-zinc-700">{member.email ?? '—'}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('detail.labels.role')}</p>
                  <div className="mt-1">
                    <RoleBadge role={member.role} />
                  </div>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('members.detail.statusLabel')}</p>
                  <div className="mt-1">
                    <StatusBadge status={member.status} />
                  </div>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('members.columns.activity')}</p>
                  <div className="mt-1">
                    <ActivityLine member={member} />
                  </div>
                </div>
                {member.created_at ? (
                  <div>
                    <p className="text-xs font-semibold uppercase text-zinc-400">{t('members.detail.memberSince')}</p>
                    <p className="text-sm text-zinc-700">{shortDate(member.created_at)}</p>
                  </div>
                ) : null}
              </div>
            </Card>

            <Card className="rounded-xl border border-zinc-200 p-4 shadow-sm sm:p-6">
              <h3 className="text-sm font-semibold text-zinc-900">{t('members.detail.statsTitle')}</h3>
              <div className="mt-3">
                {data.month_stats ? <MonthStatsView stats={data.month_stats} testId="member-month-stats" /> : <p className="text-sm text-zinc-500">{t('members.stats.error')}</p>}
              </div>
            </Card>

            <Card className="rounded-xl border border-zinc-200 p-4 shadow-sm sm:p-6">
              <h3 className="text-sm font-semibold text-zinc-900">{t('detail.latestRms.title')}</h3>
              <ul className="mt-3 space-y-2 text-sm text-zinc-600">
                {data.latest_rms.length === 0 ? (
                  <li className="text-zinc-500">{t('detail.latestRms.empty')}</li>
                ) : (
                  data.latest_rms.map((item) => (
                    <li key={item.id}>
                      <Link className="underline-offset-2 hover:underline" to={`/dashboard/rms/${item.id}`}>
                        {t('members.detail.latestItem', {
                          id: item.id,
                          location: item.location_name ?? t('members.detail.locationUnknown', { id: item.location_id ?? '' }),
                          date: shortDate(item.created_at),
                        })}
                      </Link>
                    </li>
                  ))
                )}
              </ul>
            </Card>

            <Card className="rounded-xl border border-zinc-200 p-4 shadow-sm sm:p-6">
              <h3 className="text-sm font-semibold text-zinc-900">{t('detail.latestInterventions.title')}</h3>
              <ul className="mt-3 space-y-2 text-sm text-zinc-600">
                {data.latest_interventions.length === 0 ? (
                  <li className="text-zinc-500">{t('detail.latestInterventions.empty')}</li>
                ) : (
                  data.latest_interventions.map((item) => (
                    <li key={item.id}>
                      <Link className="underline-offset-2 hover:underline" to={`/dashboard/interventions/${item.id}`}>
                        {t('members.detail.latestItem', {
                          id: item.id,
                          location: item.location_name ?? t('members.detail.locationUnknown', { id: item.location_id ?? '' }),
                          date: shortDate(item.created_at),
                        })}
                      </Link>
                    </li>
                  ))
                )}
              </ul>
            </Card>
          </div>

          <div className="space-y-6">
            <Card className="rounded-xl border border-zinc-200 p-4 shadow-sm sm:p-6" data-testid="member-actions">
              <h3 className="text-sm font-semibold text-zinc-900">{t('members.detail.actionsTitle')}</h3>
              <div className="mt-3 flex flex-col gap-2">
                {canEdit ? (
                  <Button variant="outline" onClick={() => actions.open('edit', member)} data-testid="detail-edit">
                    {t('members.menu.edit')}
                  </Button>
                ) : null}
                {member.can.reset_password ? (
                  <Button variant="outline" onClick={() => actions.open('reset', member)} data-testid="detail-reset">
                    {t('members.menu.resetPassword')}
                  </Button>
                ) : null}
                {member.can.sign_out ? (
                  <Button variant="outline" onClick={() => actions.open('signOut', member)} data-testid="detail-signout">
                    {t('members.menu.signOut')}
                  </Button>
                ) : null}
                {member.can.disable ? (
                  <Button variant="outline" onClick={() => actions.open('disable', member)} data-testid="detail-disable">
                    {t('members.menu.disable')}
                  </Button>
                ) : null}
                {member.can.enable ? (
                  <Button variant="outline" onClick={() => void actions.enable(member)} data-testid="detail-enable">
                    {t('members.menu.enable')}
                  </Button>
                ) : null}
                {member.can.remove ? (
                  <Button variant="destructive" onClick={() => actions.open('remove', member)} data-testid="detail-remove">
                    {t('members.menu.remove')}
                  </Button>
                ) : null}
              </div>
            </Card>

            {member.can.reset_password ? (
              <Card className="rounded-xl border border-zinc-200 p-4 shadow-sm sm:p-6">
                <h3 className="text-sm font-semibold text-zinc-900">{t('members.detail.manualPasswordTitle')}</h3>
                <p className="mt-1 text-xs text-zinc-500">{t('members.detail.manualPasswordDescription')}</p>
                <div className="mt-4 space-y-3">
                  <input
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
                    placeholder={t('detail.resetPassword.placeholder')}
                    autoComplete="new-password"
                  />
                  <Button onClick={setManualPassword} disabled={savingPassword}>
                    {t('detail.resetPassword.save')}
                  </Button>
                </div>
              </Card>
            ) : null}
          </div>
        </div>
      ) : null}

      {actions.dialogs}
    </div>
  )
}

export default UserDetail
