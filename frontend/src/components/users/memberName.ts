import type { TFunction } from 'i18next'

import type { CompanyMember } from '../../types/company-user'

/** Name shown for a member: erased users have no name at all (placeholder with their number). */
export const memberName = (t: TFunction, member: Pick<CompanyMember, 'id' | 'erased' | 'full_name' | 'email'>) =>
  member.erased ? t('users:members.erasedUser', { id: member.id }) : member.full_name || member.email || t('users:members.noName')
