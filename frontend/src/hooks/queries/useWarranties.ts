import { useQuery, useQueryClient } from '@tanstack/react-query'

import usePlanFeatures from '../usePlanFeatures'
import { getWarranties, getWarrantySummary, type WarrantiesQuery } from '../../services/api'

const oneMinute = 60 * 1000

/** Warranties (GET /api/warranties). Failing / unavailable = no warranties shown, never an error screen where it is only a hint. */
export const useWarranties = (query: WarrantiesQuery = {}, enabled = true) => {
  const { has } = usePlanFeatures()
  return useQuery({
    queryKey: ['warranties', query],
    queryFn: () => getWarranties(query),
    enabled: enabled && has('warranties'), // plan without warranties: no request (the server answers 403 feature_not_in_plan)
    staleTime: oneMinute,
    retry: false,
  })
}

/** In-force warranties (active + expiring soon) of one location: for the notice in the RMS / intervention forms. */
export const useActiveWarrantiesForLocation = (locationId: number | null | undefined) =>
  useWarranties({ location_id: locationId ?? undefined, state: 'in_force' }, Boolean(locationId))

/** Counts + the 5 soonest ending warranties for the Home card (GET /api/warranties/summary, also triggers the admin reminders). */
export const useWarrantySummary = () =>
  useQuery({
    queryKey: ['warranty-summary'],
    queryFn: getWarrantySummary,
    staleTime: 5 * oneMinute,
    retry: false,
  })

/** Call after any warranty change: lists, summary, calendar and global search all depend on it. */
export const useInvalidateWarranties = () => {
  const queryClient = useQueryClient()
  return () =>
    Promise.all(
      ['warranties', 'warranty-summary', 'calendar', 'global-search'].map((key) => queryClient.invalidateQueries({ queryKey: [key] }))
    )
}
