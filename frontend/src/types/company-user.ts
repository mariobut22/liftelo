// Company user management (admin): GET /api/company-users, see docs/infrastructure.md "Korisnici tvrtke"
export type CompanyUserRole = 'admin' | 'technician' | 'viewer'
export type CompanyUserStatus = 'active' | 'disabled' | 'invited'

export interface CompanyMember {
  id: number
  email: string | null
  full_name: string | null
  role: CompanyUserRole
  status: CompanyUserStatus
  erased: boolean
  is_self: boolean
  is_superadmin: boolean
  other_companies: number
  is_last_admin: boolean
  created_at: string | null
  last_login_at: string | null
  last_login_seconds_ago: number | null
  last_seen_at: string | null
  last_seen_seconds_ago: number | null
  online: boolean
  can: {
    edit_name: boolean
    edit_role: boolean
    disable: boolean
    enable: boolean
    remove: boolean
    reset_password: boolean
    sign_out: boolean
  }
}

export interface CompanyInvitation {
  invitation_id: number
  email: string
  role: CompanyUserRole
  status: 'invited'
  expires_at: string | null
}

export interface CompanyMembersResponse {
  members: CompanyMember[]
  invitations: CompanyInvitation[]
  email_configured: boolean
}

export interface CompanyMonthStats {
  month: string
  rms: number
  interventions: number
  work_orders_completed: number
}

export interface CompanyMemberDetail {
  member: CompanyMember
  month_stats: CompanyMonthStats | null
  latest_rms: Array<{ id: number; location_id: number | null; location_name: string | null; created_at: string | null }>
  latest_interventions: Array<{ id: number; location_id: number | null; location_name: string | null; created_at: string | null }>
  email_configured: boolean
}

export interface ResetLinkResult {
  email_configured: boolean
  email_sent: boolean
  expires_at: string
  expires_in_minutes: number
  reset_url?: string
}
