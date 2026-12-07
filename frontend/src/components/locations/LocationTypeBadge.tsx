import { useTranslation } from 'react-i18next'

import { locationTypeLabel, locationTypeOf } from '../../lib/locationAddress'

/** Small neutral text badge: "Residential building" / "Company". */
function LocationTypeBadge({ location, className = '' }: { location: { location_type?: string | null }; className?: string }) {
  const { t } = useTranslation()
  return (
    <span
      className={`inline-flex items-center rounded-md border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600 ${className}`}
      data-testid="location-type-badge"
      data-type={locationTypeOf(location)}
    >
      {locationTypeLabel(t, location)}
    </span>
  )
}

export default LocationTypeBadge
