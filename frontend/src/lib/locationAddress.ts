import type { TFunction } from 'i18next'

/** Location type: residential building (default) or company (migration 20261207; older servers send no type = residential). */
export type LocationType = 'residential' | 'company'

type AddressSource = {
  location_type?: string | null
  address?: string | null
  postal_code?: string | null
  city?: string | null
}

export const locationTypeOf = (location?: { location_type?: string | null } | null): LocationType =>
  location?.location_type === 'company' ? 'company' : 'residential'

export const locationTypeLabel = (t: TFunction, location?: { location_type?: string | null } | null) =>
  t(`locations:locationType.${locationTypeOf(location)}`)

/** "<postal code> <city>" with only what exists ('' when neither). */
export const postalCityLine = (location?: AddressSource | null) =>
  [location?.postal_code, location?.city].map((part) => (part ?? '').trim()).filter(Boolean).join(' ')

/** Address block lines: street address, then "<postal code> <city>" (never empty lines). The street address is printed as stored. */
export const addressLines = (location?: AddressSource | null): string[] =>
  [(location?.address ?? '').trim(), postalCityLine(location)].filter(Boolean)
