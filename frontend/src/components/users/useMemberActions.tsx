import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { memberName } from './memberName'
import {
  createMemberResetLink,
  disableCompanyMember,
  enableCompanyMember,
  removeCompanyMember,
  signOutCompanyMember,
  updateCompanyMember,
} from '../../services/api'
import type { CompanyMember, CompanyUserRole, ResetLinkResult } from '../../types/company-user'

type DialogKind = 'edit' | 'disable' | 'signOut' | 'remove' | 'reset'

const inputClass = 'w-full rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900'
const errorMessage = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback)

interface Options {
  /** e-mail sending is configured on the server (changes the wording of the reset dialog) */
  emailConfigured: boolean
  /** called after the member was removed (detail page goes back to the list) */
  onRemoved?: (member: CompanyMember) => void
}

/**
 * All admin actions on one company member (edit, disable/enable, sign out everywhere, remove, reset link) with their
 * confirmation dialogs. Used by the users list and by the user detail page: render `dialogs` once, call `open(kind, member)`.
 */
export function useMemberActions({ emailConfigured, onRemoved }: Options) {
  const { t } = useTranslation('users')
  const queryClient = useQueryClient()
  const [kind, setKind] = useState<DialogKind | null>(null)
  const [member, setMember] = useState<CompanyMember | null>(null)
  const [busy, setBusy] = useState(false)
  // edit form
  const [name, setName] = useState('')
  const [role, setRole] = useState<CompanyUserRole>('technician')
  // remove form
  const [anonymize, setAnonymize] = useState(false)
  // reset result
  const [resetResult, setResetResult] = useState<ResetLinkResult | null>(null)
  const linkRef = useRef<HTMLInputElement>(null)

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['company-users'] })
    await queryClient.invalidateQueries({ queryKey: ['company-user'] })
    await queryClient.invalidateQueries({ queryKey: ['billing'] })
  }

  const close = () => {
    if (busy) return
    setKind(null)
  }

  const open = (next: DialogKind, target: CompanyMember) => {
    setMember(target)
    setKind(next)
    setResetResult(null)
    setAnonymize(false)
    if (next === 'edit') {
      setName(target.full_name ?? '')
      setRole(target.role)
    }
  }

  const run = async (task: () => Promise<void>, fallbackError: string) => {
    setBusy(true)
    try {
      await task()
    } catch (err) {
      toast.error(errorMessage(err, fallbackError))
    } finally {
      setBusy(false)
    }
  }

  const enable = async (target: CompanyMember) => {
    await run(async () => {
      await enableCompanyMember(target.id)
      toast.success(t('members.enable.success'))
      await refresh()
    }, t('errors.load'))
  }

  const submitEdit = () =>
    run(async () => {
      if (!member) return
      const payload: { role?: CompanyUserRole; full_name?: string } = {}
      if (member.can.edit_name && name.trim() && name.trim() !== (member.full_name ?? '')) payload.full_name = name.trim()
      if (member.can.edit_role && role !== member.role) payload.role = role
      if (Object.keys(payload).length === 0) {
        toast.message(t('members.edit.nothingChanged'))
        setKind(null)
        return
      }
      await updateCompanyMember(member.id, payload)
      toast.success(t('members.edit.success'))
      setKind(null)
      await refresh()
    }, t('errors.load'))

  const submitDisable = () =>
    run(async () => {
      if (!member) return
      await disableCompanyMember(member.id)
      toast.success(t('members.disable.success'))
      setKind(null)
      await refresh()
    }, t('errors.load'))

  const submitSignOut = () =>
    run(async () => {
      if (!member) return
      await signOutCompanyMember(member.id)
      toast.success(t('members.signOut.success'))
      setKind(null)
      await refresh()
    }, t('errors.load'))

  const submitRemove = () =>
    run(async () => {
      if (!member) return
      await removeCompanyMember(member.id, anonymize)
      toast.success(anonymize ? t('members.remove.successErased') : t('members.remove.success'))
      setKind(null)
      await refresh()
      onRemoved?.(member)
    }, t('toast.removeError'))

  const submitReset = () =>
    run(async () => {
      if (!member) return
      const result = await createMemberResetLink(member.id)
      setResetResult(result)
      void refresh() // do not keep the dialog "busy" while the list reloads
    }, t('detail.resetPassword.error'))

  const copyLink = async () => {
    const url = resetResult?.reset_url
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      toast.success(t('members.reset.copied'))
    } catch {
      linkRef.current?.select()
      try {
        if (document.execCommand('copy')) {
          toast.success(t('members.reset.copied'))
          return
        }
      } catch {
        /* fall through */
      }
      toast.error(t('members.reset.copyFailed'))
    }
  }

  const name4 = member ? memberName(t, member) : ''
  const roleBlocked = member ? member.is_self || member.is_last_admin || !member.can.edit_role : true

  const dialogs = (
    <>
      <Dialog open={kind === 'edit'} onOpenChange={(next) => (!next ? close() : undefined)}>
        <DialogContent className="max-w-md p-6">
          <DialogTitle>{t('members.edit.title')}</DialogTitle>
          <DialogDescription className="mt-1">{t('members.edit.description', { name: name4 })}</DialogDescription>
          <div className="mt-4 space-y-4">
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-zinc-700" htmlFor="member-edit-name">
                {t('members.edit.nameLabel')}
              </label>
              <input
                id="member-edit-name"
                className={inputClass}
                value={name}
                maxLength={255}
                disabled={!member?.can.edit_name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium text-zinc-700" htmlFor="member-edit-role">
                {t('members.edit.roleLabel')}
              </label>
              <select
                id="member-edit-role"
                className={inputClass}
                value={role}
                disabled={roleBlocked}
                onChange={(event) => setRole(event.target.value as CompanyUserRole)}
              >
                <option value="admin">{t('invite.roleOptions.admin')}</option>
                <option value="technician">{t('invite.roleOptions.technician')}</option>
                <option value="viewer">{t('invite.roleOptions.viewer')}</option>
              </select>
              {member?.is_self ? <p className="text-xs text-zinc-500">{t('members.edit.ownRoleHint')}</p> : null}
              {member && !member.is_self && member.is_last_admin ? <p className="text-xs text-amber-700">{t('members.edit.lastAdminHint')}</p> : null}
            </div>
          </div>
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" disabled={busy} onClick={close}>
              {t('members.edit.cancel')}
            </Button>
            <Button disabled={busy || (member?.can.edit_name && !name.trim())} onClick={submitEdit} data-testid="member-edit-save">
              {busy ? t('members.edit.saving') : t('members.edit.save')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'disable'} onOpenChange={(next) => (!next ? close() : undefined)}>
        <DialogContent className="max-w-md p-6">
          <DialogTitle>{t('members.disable.title')}</DialogTitle>
          <DialogDescription className="mt-2 text-zinc-600">{t('members.disable.description', { name: name4 })}</DialogDescription>
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" disabled={busy} onClick={close}>
              {t('members.edit.cancel')}
            </Button>
            <Button variant="destructive" disabled={busy} onClick={submitDisable} data-testid="member-disable-confirm">
              {t('members.disable.confirm')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'signOut'} onOpenChange={(next) => (!next ? close() : undefined)}>
        <DialogContent className="max-w-md p-6">
          <DialogTitle>{t('members.signOut.title')}</DialogTitle>
          <DialogDescription className="mt-2 text-zinc-600">{t('members.signOut.description', { name: name4 })}</DialogDescription>
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" disabled={busy} onClick={close}>
              {t('members.edit.cancel')}
            </Button>
            <Button disabled={busy} onClick={submitSignOut} data-testid="member-signout-confirm">
              {t('members.signOut.confirm')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'remove'} onOpenChange={(next) => (!next ? close() : undefined)}>
        <DialogContent className="max-w-md p-6">
          <DialogTitle>{t('members.remove.title')}</DialogTitle>
          <DialogDescription className="mt-2 text-zinc-600">{t('members.remove.description', { name: name4 })}</DialogDescription>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-zinc-600">
            <li>{t('members.remove.effectHistory')}</li>
            <li>{t('members.remove.effectSeat')}</li>
          </ul>
          <label className="mt-4 flex items-start gap-2 rounded-lg border border-zinc-200 p-3 text-sm text-zinc-700">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4"
              checked={anonymize}
              onChange={(event) => setAnonymize(event.target.checked)}
              data-testid="member-remove-anonymize"
            />
            <span>
              <span className="block font-medium">{t('members.remove.anonymizeLabel')}</span>
              <span className="block text-xs text-zinc-500">{t('members.remove.anonymizeHint')}</span>
            </span>
          </label>
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" disabled={busy} onClick={close}>
              {t('members.remove.cancel')}
            </Button>
            <Button variant="destructive" disabled={busy} onClick={submitRemove} data-testid="member-remove-confirm">
              {anonymize ? t('members.remove.confirmErase') : t('members.remove.confirm')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={kind === 'reset'} onOpenChange={(next) => (!next ? close() : undefined)}>
        <DialogContent className="max-w-md p-6">
          <DialogTitle>{resetResult && !resetResult.email_sent ? t('members.reset.linkTitle') : t('members.reset.title')}</DialogTitle>
          {!resetResult ? (
            <>
              <DialogDescription className="mt-2 text-zinc-600">{t('members.reset.description', { name: name4 })}</DialogDescription>
              <p className="mt-3 rounded-lg bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
                {emailConfigured ? t('members.reset.emailOn', { email: member?.email ?? '' }) : t('members.reset.emailOff')}
              </p>
              <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="outline" disabled={busy} onClick={close}>
                  {t('members.reset.cancel')}
                </Button>
                <Button disabled={busy} onClick={submitReset} data-testid="member-reset-send">
                  {busy ? t('members.reset.sending') : t('members.reset.send')}
                </Button>
              </div>
            </>
          ) : resetResult.email_sent ? (
            <>
              <DialogDescription className="mt-2 text-zinc-600" data-testid="member-reset-emailed">
                {t('members.reset.sent', { email: member?.email ?? '' })}
              </DialogDescription>
              <p className="mt-2 text-xs text-zinc-500">{t('members.reset.sentHint', { minutes: resetResult.expires_in_minutes })}</p>
              <div className="mt-6 flex justify-end">
                <Button onClick={close}>{t('members.reset.close')}</Button>
              </div>
            </>
          ) : (
            <>
              <DialogDescription className="mt-2 text-zinc-600">{t('members.reset.linkHint', { minutes: resetResult.expires_in_minutes })}</DialogDescription>
              <label className="mt-3 block text-xs font-semibold uppercase text-zinc-400" htmlFor="member-reset-url">
                {t('members.reset.linkLabel')}
              </label>
              <input
                id="member-reset-url"
                ref={linkRef}
                readOnly
                value={resetResult.reset_url ?? ''}
                onFocus={(event) => event.currentTarget.select()}
                className={`${inputClass} mt-1 font-mono text-xs`}
                data-testid="member-reset-url"
              />
              <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="outline" onClick={close}>
                  {t('members.reset.close')}
                </Button>
                <Button onClick={copyLink} data-testid="member-reset-copy">
                  {t('members.reset.copy')}
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )

  return { open, enable, dialogs, busy }
}
