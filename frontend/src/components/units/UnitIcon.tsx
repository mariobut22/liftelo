import { ArrowUpDown } from 'lucide-react'

import type { UnitType } from '../../lib/units'

/** Elevator = up/down arrows, escalator = a diagonal staircase (lucide has no escalator icon). */
export function UnitIcon({ type, className = 'h-3.5 w-3.5' }: { type: UnitType; className?: string }) {
  if (type === 'escalator') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden
        data-unit-icon="escalator"
      >
        <path d="M3 21h4v-4h4v-4h4V9h6" />
        <path d="M17 5l4 4-4 4" />
      </svg>
    )
  }
  return <ArrowUpDown className={className} aria-hidden data-unit-icon="elevator" />
}
