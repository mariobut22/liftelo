import { useQuery, useQueryClient } from '@tanstack/react-query'

import { getLocationAssignments } from '../../services/api'

const fiveMinutes = 1000 * 60 * 5

/**
 * Location assignments (GET /api/location-assignments): admin = everything (counts, assignable people), technician = own,
 * viewer = nothing. A server without the migration answers 503 -> `available` stays false and the whole feature is hidden.
 */
export const useLocationAssignments = (enabled = true) => {
  const query = useQuery({
    queryKey: ['location-assignments'],
    queryFn: getLocationAssignments,
    enabled,
    staleTime: fiveMinutes,
    retry: false,
  })
  return { ...query, available: query.isSuccess }
}

/** Call after any assignment change: every place that shows an assignee or "my" locations depends on it. */
export const useInvalidateAssignments = () => {
  const queryClient = useQueryClient()
  return () =>
    Promise.all(
      ['location-assignments', 'locations', 'locations-with-activity', 'location', 'rms-deadlines', 'calendar'].map((key) =>
        queryClient.invalidateQueries({ queryKey: [key] })
      )
    )
}
