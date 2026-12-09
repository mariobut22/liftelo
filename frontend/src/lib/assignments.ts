import type { Location } from '../types/location'

/** "Ivan Horvat" -> "IH", "tech1" -> "T" (max 2 letters, for the small assignee badge). */
export const initialsOf = (name: string | null | undefined): string => {
  const parts = String(name ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (!parts.length) return '?'
  const letters = parts.length === 1 ? parts[0].slice(0, 1) : parts[0].slice(0, 1) + parts[parts.length - 1].slice(0, 1)
  return letters.toUpperCase()
}

/** My locations first (stable, the rest keeps its order); nothing is hidden. */
export const mineFirst = <T extends Pick<Location, 'assigned_to_me'>>(list: T[]): T[] => [
  ...list.filter((item) => item.assigned_to_me),
  ...list.filter((item) => !item.assigned_to_me),
]
