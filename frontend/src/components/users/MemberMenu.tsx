import { MoreHorizontal } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { memberName } from './memberName'
import type { CompanyMember } from '../../types/company-user'

type Handlers = {
  onOpen?: (member: CompanyMember) => void
  onEdit: (member: CompanyMember) => void
  onDisable: (member: CompanyMember) => void
  onEnable: (member: CompanyMember) => void
  onReset: (member: CompanyMember) => void
  onSignOut: (member: CompanyMember) => void
  onRemove: (member: CompanyMember) => void
}

/** The "..." row menu. Items appear only when the server says the action is allowed (`member.can`). */
export default function MemberMenu({ member, ...h }: { member: CompanyMember } & Handlers) {
  const { t } = useTranslation('users')
  const canEdit = member.can.edit_name || member.can.edit_role
  const any = Boolean(h.onOpen) || canEdit || member.can.disable || member.can.enable || member.can.reset_password || member.can.sign_out || member.can.remove
  if (!any) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-9 w-9 px-0"
          aria-label={t('members.menu.label', { name: memberName(t, member) })}
          data-testid={`member-menu-${member.id}`}
        >
          <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6}>
        {h.onOpen ? <DropdownMenuItem onClick={() => h.onOpen?.(member)}>{t('members.menu.open')}</DropdownMenuItem> : null}
        {canEdit ? <DropdownMenuItem onClick={() => h.onEdit(member)}>{t('members.menu.edit')}</DropdownMenuItem> : null}
        {member.can.disable ? <DropdownMenuItem onClick={() => h.onDisable(member)}>{t('members.menu.disable')}</DropdownMenuItem> : null}
        {member.can.enable ? <DropdownMenuItem onClick={() => h.onEnable(member)}>{t('members.menu.enable')}</DropdownMenuItem> : null}
        {member.can.reset_password ? <DropdownMenuItem onClick={() => h.onReset(member)}>{t('members.menu.resetPassword')}</DropdownMenuItem> : null}
        {member.can.sign_out ? <DropdownMenuItem onClick={() => h.onSignOut(member)}>{t('members.menu.signOut')}</DropdownMenuItem> : null}
        {member.can.remove ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-rose-600" onClick={() => h.onRemove(member)}>
              {t('members.menu.remove')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
