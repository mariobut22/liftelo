import { useQuery, useQueryClient } from '@tanstack/react-query'

import { getElevatorLogbook, getElevatorRecordSummary } from '../../services/api'

const oneMinute = 60 * 1000

/** Service logbook of one elevator (GET /api/elevators/:id/logbook). `limit` caps the history lists (totals stay exact). */
export const useElevatorLogbook = (elevatorId: number | null, options: { limit?: number; includeVoided?: boolean } = {}) =>
  useQuery({
    queryKey: ['elevator-logbook', elevatorId, options.limit ?? null, Boolean(options.includeVoided)],
    queryFn: () => getElevatorLogbook(elevatorId as number, { limit: options.limit, include_voided: options.includeVoided }),
    enabled: Boolean(elevatorId),
    staleTime: oneMinute,
    retry: false,
  })

/** Counts + the 5 most urgent deadlines for the Home card (GET /api/elevator-records/summary, also triggers the admin reminders). */
export const useElevatorRecordSummary = () =>
  useQuery({
    queryKey: ['elevator-record-summary'],
    queryFn: getElevatorRecordSummary,
    staleTime: 5 * oneMinute,
    retry: false,
  })

/** Call after any record change: the logbook, Home summary, calendar and global search all depend on it. */
export const useInvalidateElevatorRecords = () => {
  const queryClient = useQueryClient()
  return () =>
    Promise.all(
      ['elevator-logbook', 'elevator-record-summary', 'calendar', 'global-search'].map((key) => queryClient.invalidateQueries({ queryKey: [key] }))
    )
}
