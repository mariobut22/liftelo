export interface Elevator {
  id: number
  label: string
  unit_type?: 'elevator' | 'escalator'
  serial_number?: string | null
  control_group_type?: string | null
  cabin_door_type?: string | null
  lock_type?: string | null
  machine_room_key?: string | null
  comment?: string | null
}

export interface LocationAssignee {
  id: number
  name: string
}

export interface Location {
  id: number
  name: string
  address?: string | null
  /** residential building (default) | company; absent on a server without the 20261207 migration */
  location_type?: 'residential' | 'company'
  postal_code?: string | null
  city?: string | null
  rms_frequency: number
  contact_person?: string | null
  contact_phone?: string | null
  upravitelj?: string | null
  kljuc_strojarnice?: string | null
  notes?: string | null
  latitude?: string | number | null
  longitude?: string | number | null
  elevators?: Elevator[]
  status?: string
  /** responsible technician (null = unassigned, or the server has no location_assignments table); viewers never get it */
  assignee?: LocationAssignee | null
  assigned_to_me?: boolean
}

export type LocationElevatorStatus = {
  elevator_label: string
  status: string
  source?: string
}

export type LocationWithActivity = Location & {
  last_activity?: string | null
  elevator_statuses?: LocationElevatorStatus[]
  elevator_search?: string | null
}
