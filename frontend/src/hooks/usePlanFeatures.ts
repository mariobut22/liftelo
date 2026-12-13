import { DEFAULT_FEATURE_MIN_PLAN, type PlanFeature } from '../lib/planFeatures'
import useBillingCurrent from './queries/useBillingCurrent'

/**
 * Which plan features the company has (from GET /api/billing/current). While loading, failing, for superadmin sessions and for
 * servers without the field, every feature counts as available: the server answers 403 `feature_not_in_plan` anyway.
 */
export default function usePlanFeatures() {
  const { data } = useBillingCurrent()
  const features = data?.features
  const minPlans = data?.feature_min_plan
  return {
    has: (feature: PlanFeature) => (features ? features[feature] !== false : true),
    minPlan: (feature: PlanFeature) => minPlans?.[feature] ?? DEFAULT_FEATURE_MIN_PLAN[feature],
  }
}
