/** Plan features (mirror of backend/utils/planFeatures.js; the server enforces, this only hides/explains). */
export type PlanFeature = 'logbook' | 'warranties' | 'recurring_orders' | 'push' | 'share_link'

export const PLAN_FEATURES: PlanFeature[] = ['logbook', 'warranties', 'recurring_orders', 'push', 'share_link']

/** Cheapest plan that includes the feature (used when the server answer has no `feature_min_plan`). */
export const DEFAULT_FEATURE_MIN_PLAN: Record<PlanFeature, string> = {
  logbook: 'standard',
  warranties: 'standard',
  recurring_orders: 'standard',
  push: 'standard',
  share_link: 'premium',
}

export const isPlanFeature = (value: string): value is PlanFeature => (PLAN_FEATURES as string[]).includes(value)
