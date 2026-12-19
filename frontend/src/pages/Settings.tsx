import { useEffect, useState } from 'react'
import { Building2 } from 'lucide-react'
import { toast } from 'sonner'

import { Badge } from '../components/ui/badge'
import { Card } from '../components/ui/card'
import { Button } from '../components/ui/button'
import useAuthStore from '../store/authStore'
import useCompany from '../hooks/queries/useCompany'
import {
  activateBillingPlan,
  cancelBillingAtPeriodEnd,
  createBillingCheckoutSession,
  createBillingPortalSession,
  createCompany,
  getCompanySettings,
  resumeBilling,
  getSessionSettings,
  updateCompanySettings,
  updateSessionSettings,
} from '../services/api'
import useEmailSettings from '../hooks/queries/useEmailSettings'
import useUpdateEmailSettings from '../hooks/mutations/useUpdateEmailSettings'
import useSendTestEmail from '../hooks/mutations/useSendTestEmail'
import useBillingCurrent from '../hooks/queries/useBillingCurrent'
import useBillingPlans from '../hooks/queries/useBillingPlans'
import useBetaMode from '../hooks/useBetaMode'
import CompanyEditModal from '../components/company/CompanyEditModal'
import DataExportCard from '../components/company/DataExportCard'
import LockedAccountCard from '../components/billing/LockedAccountCard'
import ElevatorUsageCard from '../components/billing/ElevatorUsageCard'
import ImportSettingsCard from '../components/import/ImportSettingsCard'
import { MULTI_COMPANY_ENABLED } from '../config/features'
import CreateCompanyModal from '../components/company/CreateCompanyModal'
import BrandingCard from '../components/company/BrandingCard'
import { useQueryClient } from '@tanstack/react-query'
import { getLocale } from '../i18n'
import { useTranslation } from 'react-i18next'
import { statusLabel } from '../lib/statusLabels'

const PLAN_SUMMARY_CODES = ['start', 'standard', 'premium', 'enterprise']
const formatLimit = (value?: number | null, unlimited = '∞') => (value === null || value === undefined ? unlimited : String(value))
const formatDate = (value?: string | null) => (value ? new Date(value).toLocaleDateString(getLocale()) : '—')

function Settings() {
  const { t } = useTranslation()

  const isAdmin = useAuthStore((state) => state.isAdmin())
  const companies = useAuthStore((state) => state.companies)
  const activeCompanyId = useAuthStore((state) => state.user?.company_id)
  const isSuperadmin = useAuthStore((state) => state.user?.role === 'superadmin')
  const fetchCompanies = useAuthStore((state) => state.fetchCompanies)
  const fetchSession = useAuthStore((state) => state.fetchSession)
  const queryClient = useQueryClient()
  const { data: company, isLoading: companyLoading, error: companyError } = useCompany()
  const billingQuery = useBillingCurrent()
  const billingPlansQuery = useBillingPlans()
  const [sessionTimeoutHours, setSessionTimeoutHours] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [emailEnabled, setEmailEnabled] = useState(false)
  const [companyLanguage, setCompanyLanguage] = useState<'hr' | 'en'>('hr')
  const [languageSaving, setLanguageSaving] = useState(false)
  const [companyEditOpen, setCompanyEditOpen] = useState(false)
  const [billingActionPending, setBillingActionPending] = useState<string | null>(null)
  const [billingInterval, setBillingInterval] = useState<'month' | 'year'>('month')
  const [creatingCompany, setCreatingCompany] = useState(false)
  const [createCompanyOpen, setCreateCompanyOpen] = useState(false)
  const emailSettings = useEmailSettings()
  const updateEmail = useUpdateEmailSettings()
  const sendTest = useSendTestEmail()
  const billing = billingQuery.data ?? null
  const betaHook = useBetaMode()
  const betaOn = billing?.beta === true || (billing?.beta === undefined && betaHook.beta) // free beta: nothing to buy, prices are informational
  const billingPlans = billingPlansQuery.data ?? []
  const billingLoading = billingQuery.isLoading || billingPlansQuery.isLoading
  const subscription = billing?.subscription ?? null
  // Trial days left (only while status = trial); the date is the first charge date when the card is added now
  const trialDaysLeft =
    subscription?.status === 'trial' && subscription.trial_ends_at
      ? Math.max(0, Math.ceil((new Date(subscription.trial_ends_at).getTime() - Date.now()) / (24 * 60 * 60 * 1000)))
      : null
  const trialRunning = trialDaysLeft !== null && trialDaysLeft > 0
  // A live Stripe subscription is changed in the customer portal (checkout would create a second one; the server answers 409 already_subscribed)
  const hasLiveSubscription =
    Boolean(subscription?.stripe_subscription_id) && ['trial', 'active', 'past_due'].includes(subscription?.status ?? '')

  useEffect(() => {
    const enabled = emailSettings.data?.company_email_enabled ?? false
    setEmailEnabled(enabled)
  }, [emailSettings.data?.company_email_enabled])

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const [sessionResponse, companyResponse] = await Promise.all([
          getSessionSettings(),
          getCompanySettings(),
        ])
        setSessionTimeoutHours(String(sessionResponse.session_timeout_hours ?? ''))
        setCompanyLanguage(companyResponse.default_language ?? 'hr')
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t('settings:settings.failedLoadSessionSettings'))
      } finally {
        setLoading(false)
      }
    }

    void loadSettings()
    // load once; the error toast text is translated at the time of the failure
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Deep links such as /dashboard/settings#billing or #data-export: scroll once the cards exist
  useEffect(() => {
    if (loading || billingLoading) return
    const id = window.location.hash.replace('#', '')
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'start' })
  }, [loading, billingLoading])

  if (!isAdmin) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold text-zinc-900">{t('settings:settings.settings')}</h1>
        <Card className="rounded-xl border border-zinc-200 p-6 text-sm text-zinc-500 shadow-sm">
          {t('settings:settings.onlyAdminCanChangeEmail')}
        </Card>
      </div>
    )
  }

  const smtpConfigured = emailSettings.data?.smtp_configured ?? false
  const emailLoading = emailSettings.isLoading

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-zinc-900">{t('settings:settings.settings')}</h1>
        <p className="text-sm text-zinc-500">{t('settings:settings.companySessionEmailNotificationSettings')}</p>
      </div>

      {companyLoading ? (
        <Card className="rounded-xl border border-zinc-200 p-6 text-center shadow-sm">{t('settings:settings.loadingCompany')}</Card>
      ) : null}

      {!companyLoading && companyError ? (
        <Card className="mx-auto w-full max-w-lg rounded-xl border border-zinc-200 p-6 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-zinc-100 text-zinc-500">
            <Building2 className="h-5 w-5" />
          </div>
          <h2 className="mt-4 text-lg font-semibold text-zinc-900">{t('common:states.error')}</h2>
          <p className="mt-2 text-sm text-zinc-500">
            {companyError instanceof Error ? companyError.message : t('settings:settings.weCanTLoadCompany')}
          </p>
        </Card>
      ) : null}

      {!companyLoading && !companyError && company ? (
        <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
          <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-zinc-900">{t('common:labels.company')}</h2>
              <p className="text-sm text-zinc-500">{t('settings:settings.companyDetailsBranding')}</p>
            </div>
            <Button variant="secondary" onClick={() => setCompanyEditOpen(true)}>
              {t('common:actions.edit')}
            </Button>
          </div>

          <div className="grid gap-6">
            <div className="space-y-4">
              <div className="grid gap-4 md:grid-cols-3">
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('common:labels.name')}</p>
                  <p className="text-sm font-semibold text-zinc-900">{company.name || '—'}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('common:labels.id')}</p>
                  <p className="text-sm font-semibold text-zinc-900">{company.id ?? '—'}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('common:labels.created')}</p>
                  <p className="text-sm font-semibold text-zinc-900">{formatDate(company.created_at)}</p>
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('common:labels.address')}</p>
                  <p className="text-sm text-zinc-700">{company.address || '—'}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('settings:settings.contactPerson')}</p>
                  <p className="text-sm text-zinc-700">{company.contact_person || '—'}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('settings:settings.contactPhone')}</p>
                  <p className="text-sm text-zinc-700">{company.contact_phone || '—'}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-zinc-400">{t('settings:settings.companyIdOib')}</p>
                  <p className="text-sm text-zinc-700">{company.oib || '—'}</p>
                </div>
              </div>

              <div>
                <p className="text-xs font-semibold uppercase text-zinc-400">{t('common:labels.notes')}</p>
                <p className="text-sm text-zinc-700">{company.notes || '—'}</p>
              </div>
            </div>

          </div>
        </Card>
      ) : null}

      {!companyLoading && !companyError && company ? <BrandingCard /> : null}

      <Card id="billing" className="rounded-xl border border-zinc-200 p-6 shadow-sm">
        <div className="mb-6 space-y-2">
          <div>
            <h2 className="text-lg font-semibold text-zinc-900">{t('settings:settings.workspaceSubscription')}</h2>
            <p className="text-sm text-zinc-500">{t('settings:settings.activeWorkspaceBillingStatusNew')}</p>
          </div>
        </div>

        {betaOn ? (
          <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 p-4" data-testid="beta-billing-notice">
            <p className="text-sm font-semibold text-emerald-900">{t('settings:billing.betaFreeTitle')}</p>
            <p className="mt-1 text-sm text-emerald-800">{t('settings:billing.betaFreeBody')}</p>
          </div>
        ) : null}

        {billing?.access?.locked && !betaOn ? (
          <LockedAccountCard
            reason={billing.access.reason}
            onSubscribe={() => document.getElementById('billing-plans')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          />
        ) : null}

        <div className="mb-6 rounded-lg border border-zinc-200 bg-zinc-50 p-4">
          <p className="text-xs uppercase tracking-wide text-zinc-400">{t('settings:settings.activeCompany')}</p>
          <p className="mt-1 text-sm font-semibold text-zinc-900">{company?.name || '—'}</p>
          <p className="mt-1 text-xs text-zinc-500">{t('settings:settings.signedUserWorksCompaniesThey')}</p>
        </div>

        {MULTI_COMPANY_ENABLED && companies.length > 0 ? (
          <div className="mb-6 space-y-2">
            <p className="text-xs uppercase tracking-wide text-zinc-400">{t('settings:settings.myWorkspaces')}</p>
            <div className="flex flex-wrap gap-2">
              {companies.map((workspace) => (
                <span
                  key={workspace.id}
                  className={`rounded-full border px-3 py-1 text-xs ${
                    workspace.id === activeCompanyId
                      ? 'border-zinc-900 bg-zinc-900 text-white'
                      : 'border-zinc-200 bg-white text-zinc-600'
                  }`}
                >
                  {workspace.name}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {billingLoading ? (
          <p className="text-sm text-zinc-500">{t('settings:settings.loadingSubscription')}</p>
        ) : billing ? (
          <div className="grid gap-4 md:grid-cols-4">
            <div className="rounded-lg border border-zinc-200 p-4">
              <p className="text-xs uppercase tracking-wide text-zinc-400">{t('common:labels.plan')}</p>
              <p className="mt-1 text-sm font-semibold text-zinc-900">{billing.subscription?.plan.name ?? '—'}</p>
            </div>
            <div className="rounded-lg border border-zinc-200 p-4">
              <p className="text-xs uppercase tracking-wide text-zinc-400">{t('common:labels.status')}</p>
              <p className="mt-1 text-sm font-semibold text-zinc-900">{betaOn ? t('settings:billing.betaStatus') : billing.subscription?.status ? statusLabel(t, billing.subscription.status) : '—'}</p>
            </div>
            <div className="rounded-lg border border-zinc-200 p-4">
              <p className="text-xs uppercase tracking-wide text-zinc-400">{betaOn ? t('settings:billing.betaPriceLabel') : t('settings:settings.trialEnds')}</p>
              <p className="mt-1 text-sm font-semibold text-zinc-900">{betaOn ? t('settings:billing.betaFreeShort') : formatDate(billing.subscription?.trial_ends_at)}</p>
              {!betaOn && trialDaysLeft !== null ? (
                <p className="mt-1 text-xs text-zinc-500" data-testid="trial-days-left">
                  {trialDaysLeft > 0 ? t('settings:billing.trialDaysLeft', { count: trialDaysLeft }) : t('settings:billing.trialEnded')}
                </p>
              ) : null}
            </div>
            <div className="rounded-lg border border-zinc-200 p-4">
              <p className="text-xs uppercase tracking-wide text-zinc-400">{t('common:labels.users')}</p>
              <p className="mt-1 text-sm font-semibold text-zinc-900">
                {t('settings:settings.admins', { admins: billing.usage.admins })}{formatLimit(billing.usage.admin_limit)}
              </p>
              <p className="text-sm font-semibold text-zinc-900">
                {t('settings:settings.technicians', { technicians: billing.usage.technicians })}{formatLimit(billing.usage.technician_limit)}
              </p>
              <p className="mt-1 text-xs text-zinc-500">{t('settings:settings.pendingInvites', { pending_invites: billing.usage.pending_invites })}</p>
            </div>
            <ElevatorUsageCard usage={billing.usage} />
          </div>
        ) : (
          <p className="text-sm text-zinc-500">{t('settings:settings.billingDetailsAreCurrentlyUnavailable')}</p>
        )}

        {billing ? (
          <div className="mt-6 space-y-3">
            <p className="text-xs uppercase tracking-wide text-zinc-400">{betaOn ? t('settings:billing.betaPlansTitle') : t('settings:settings.planManagement')}</p>
            {betaOn ? null : (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={billingActionPending !== null || !billing.subscription?.stripe_customer_id}
                onClick={async () => {
                  setBillingActionPending('portal')
                  try {
                    const session = await createBillingPortalSession({ return_path: '/dashboard/settings#billing' })
                    window.location.href = session.url
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : t('settings:settings.failedOpenBillingPortal'))
                  } finally {
                    setBillingActionPending(null)
                  }
                }}
              >
                {billingActionPending === 'portal' ? t('settings:settings.opening') : t('settings:settings.manageBilling')}
              </Button>
            </div>
            )}
            {billingPlans.some((plan) => plan.checkout_yearly_available) ? (
              <div className="flex flex-wrap items-center gap-2" data-testid="billing-interval">
                {(['month', 'year'] as const).map((value) => (
                  <Button key={value} size="sm" variant={billingInterval === value ? 'secondary' : 'outline'} onClick={() => setBillingInterval(value)}>
                    {value === 'month' ? t('plans:billingMonthly') : t('plans:billingYearly')}
                  </Button>
                ))}
                {billingInterval === 'year' ? <span className="text-xs text-zinc-500">{t('plans:yearlyHint')}</span> : null}
              </div>
            ) : null}
            <p className="text-xs text-zinc-500">{t('plans:vatNote')}</p>
            <div id="billing-plans" className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              {billingPlans.map((plan) => {
                const isCurrentPlan = subscription?.plan.code === plan.code
                // "current" (button disabled) only for a PAID plan; during the trial the starter plan can be bought like any other
                const isCurrent = isCurrentPlan && subscription?.status === 'active'
                const contactOnly = plan.self_serve === false // Enterprise: by agreement, never checkout
                const yearly = billingInterval === 'year' && plan.checkout_yearly_available === true
                const isStripePlan = !betaOn && !contactOnly && (yearly ? plan.checkout_yearly_available === true : plan.checkout_available === true)
                // a paid plan without a Stripe price cannot be bought yet; the server refuses it too (409 payment_required), only a superadmin may set it
                const isUnavailable = !betaOn && !contactOnly && !isStripePlan && plan.price_cents > 0 && !isSuperadmin
                const subscribeBlocked = hasLiveSubscription && isStripePlan
                return (
                  <div
                    key={plan.id}
                    data-testid={`plan-card-${plan.code}`}
                    className={`rounded-lg border p-4 ${isCurrentPlan ? 'border-zinc-900' : 'border-zinc-200'}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="text-sm font-semibold text-zinc-900">{plan.name}</p>
                        <p className="mt-1 text-xl font-semibold text-zinc-900" data-testid={`plan-price-${plan.code}`}>
                          {contactOnly
                            ? t('plans:fromPrice', { value: (plan.price_cents / 100).toFixed(0) })
                            : plan.price_cents === 0
                              ? t('settings:settings.free')
                              : yearly
                                ? t('plans:yearPrice', { value: ((plan.yearly_price_cents ?? plan.price_cents * 10) / 100).toFixed(0) })
                                : t('settings:settings.month', { value: (plan.price_cents / 100).toFixed(0) })}
                        </p>
                        <p className="mt-1 text-xs text-zinc-500" data-testid={`plan-elevators-${plan.code}`}>
                          {plan.elevator_limit === null || plan.elevator_limit === undefined
                            ? t('settings:billing.planElevatorsUnlimited')
                            : t('settings:billing.planElevatorsUpTo', { count: plan.elevator_limit })}
                        </p>
                        <p className="mt-1 text-xs text-zinc-500">
                          {plan.admin_limit == null && plan.technician_limit == null
                            ? t('plans:unlimitedUsers')
                            : t('settings:settings.planLimits', { admins: formatLimit(plan.admin_limit, t('settings:settings.unlimited')), technicians: formatLimit(plan.technician_limit, t('settings:settings.unlimited')) })}
                        </p>
                        {PLAN_SUMMARY_CODES.includes(plan.code) ? (
                          <p className="mt-2 text-xs text-zinc-600" data-testid={`plan-summary-${plan.code}`}>{t(`plans:summary.${plan.code}`)}</p>
                        ) : null}
                        {plan.features && plan.features.length > 0 ? (
                          <ul className="mt-2 space-y-0.5 text-xs text-zinc-600" data-testid={`plan-features-${plan.code}`}>
                            {plan.features.map((feature) => (
                              <li key={feature}>+ {t(`plans:features.${feature}`, { defaultValue: feature })}</li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                      {isCurrent ? (
                        <Badge className="border-emerald-200 bg-emerald-100 text-emerald-700">{t('settings:settings.current')}</Badge>
                      ) : isCurrentPlan ? (
                        <Badge className="border-zinc-200 bg-zinc-100 text-zinc-700">{t('settings:billing.yourPlan')}</Badge>
                      ) : null}
                    </div>
                    <div className="mt-3">
                      {contactOnly ? (
                        <a
                          href="mailto:info@liftelo.app?subject=Liftelo%20Enterprise"
                          data-testid={`plan-contact-${plan.code}`}
                          className="inline-flex h-9 w-full items-center justify-center rounded-md border border-zinc-200 bg-white px-3 text-sm font-medium text-zinc-900 hover:bg-zinc-50"
                        >
                          {t('plans:contactUs')}
                        </a>
                      ) : betaOn ? (
                        <p
                          data-testid={`plan-beta-free-${plan.code}`}
                          className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-center text-sm font-medium text-emerald-800"
                        >
                          {t('settings:billing.betaFreeShort')}
                        </p>
                      ) : (
                      <Button
                        size="sm"
                        className="w-full"
                        variant={isCurrent ? 'secondary' : 'outline'}
                        disabled={isCurrent || isUnavailable || subscribeBlocked || billingActionPending !== null}
                        onClick={async () => {
                          setBillingActionPending(`activate:${plan.code}`)
                          try {
                            if (isStripePlan) {
                              const checkout = await createBillingCheckoutSession({
                                plan_code: plan.code,
                                interval: yearly ? 'year' : 'month',
                                success_path: '/dashboard/settings#billing',
                                cancel_path: '/dashboard/settings#billing',
                              })
                              window.location.href = checkout.url
                              return
                            }

                            const current = await activateBillingPlan(plan.code)
                            queryClient.setQueryData(['billing', 'current', activeCompanyId], current)
                            toast.success(t('settings:settings.planActivated', { name: plan.name }))
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : t('settings:settings.failedActivatePlan'))
                          } finally {
                            setBillingActionPending(null)
                          }
                        }}
                      >
                        {billingActionPending === `activate:${plan.code}`
                          ? isStripePlan
                            ? t('settings:settings.openingBilling')
                            : t('settings:settings.activating')
                          : isCurrent
                            ? t('common:status.active')
                            : isUnavailable
                              ? t('settings:settings.notAvailableYet')
                              : isStripePlan
                                ? t('settings:billing.subscribe')
                                : t('settings:settings.activate')}
                      </Button>
                      )}
                    </div>
                    {isStripePlan && !isCurrent && !subscribeBlocked ? (
                      <p className="mt-2 text-xs text-zinc-500" data-testid={`plan-charge-note-${plan.code}`}>
                        {trialRunning
                          ? t('settings:billing.chargeAtTrialEnd', { date: formatDate(subscription?.trial_ends_at) })
                          : t('settings:billing.chargeNow')}
                      </p>
                    ) : null}
                    {subscribeBlocked ? <p className="mt-2 text-xs text-zinc-500">{t('settings:billing.changeInPortal')}</p> : null}
                    {isUnavailable && !isCurrent ? (
                      <p className="mt-2 text-xs text-zinc-500" data-testid={`plan-unavailable-${plan.code}`}>{t('settings:settings.onlinePaymentUnavailable')}</p>
                    ) : null}
                  </div>
                )
              })}
            </div>

            {betaOn ? null : (
            <div className="mt-2 flex flex-wrap gap-2">
              {billing.subscription?.cancel_at_period_end ? (
                <Button
                  variant="outline"
                  disabled={billingActionPending !== null}
                  onClick={async () => {
                    setBillingActionPending('resume')
                    try {
                      const current = await resumeBilling()
                      queryClient.setQueryData(['billing', 'current', activeCompanyId], current)
                      toast.success(t('settings:settings.subscriptionResumed'))
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : t('settings:settings.failedResumeSubscription'))
                    } finally {
                      setBillingActionPending(null)
                    }
                  }}
                >
                  {billingActionPending === 'resume' ? t('common:states.saving') : t('settings:settings.resumeSubscription')}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  disabled={billingActionPending !== null}
                  onClick={async () => {
                    setBillingActionPending('cancel')
                    try {
                      const current = await cancelBillingAtPeriodEnd()
                      queryClient.setQueryData(['billing', 'current', activeCompanyId], current)
                      toast.success(t('settings:settings.subscriptionWillCanceledAtEnd'))
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : t('settings:settings.failedCancelSubscription'))
                    } finally {
                      setBillingActionPending(null)
                    }
                  }}
                >
                  {billingActionPending === 'cancel' ? t('common:states.saving') : t('settings:settings.cancelAtPeriodEnd')}
                </Button>
              )}
            </div>
            )}
          </div>
        ) : null}

        {MULTI_COMPANY_ENABLED ? (
        <div className="mt-6 flex items-start justify-between gap-4 rounded-lg border border-dashed border-zinc-300 p-4">
          <div>
            <p className="text-sm font-semibold text-zinc-900">{t('settings:settings.newCompanyOptional')}</p>
            <p className="text-xs text-zinc-500">{t('settings:settings.createAdditionalWorkspaceIfWant')}</p>
          </div>
          <Button variant="outline" disabled={creatingCompany} onClick={() => setCreateCompanyOpen(true)}>
            {t('settings:settings.createCompany')}
          </Button>
        </div>
        ) : null}
      </Card>

      <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
        <div className="space-y-2">
          <h2 className="text-lg font-semibold text-zinc-900">{t('settings:settings.sessionTimeout')}</h2>
          <p className="text-sm text-zinc-500">
            {t('settings:settings.default720Hours30Days')}
          </p>
        </div>
        <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-2">
            <label className="text-sm font-medium text-zinc-700" htmlFor="session-timeout">
              {t('settings:settings.sessionTimeoutHours')}
            </label>
            <input
              id="session-timeout"
              type="number"
              min={1}
              value={sessionTimeoutHours}
              onChange={(event) => setSessionTimeoutHours(event.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
              disabled={loading}
            />
          </div>
          <Button
            onClick={async () => {
              const value = Number(sessionTimeoutHours)
              if (!Number.isFinite(value) || value <= 0) {
                toast.error(t('settings:settings.pleaseEnterValidNumberHours'))
                return
              }
              setSaving(true)
              try {
                const response = await updateSessionSettings({ session_timeout_hours: value })
                setSessionTimeoutHours(String(response.session_timeout_hours))
                toast.success(t('settings:settings.sessionTimeoutUpdated'))
              } catch (err) {
                toast.error(err instanceof Error ? err.message : t('settings:settings.failedUpdateSessionSettings'))
              } finally {
                setSaving(false)
              }
            }}
            disabled={saving || loading}
          >
            {saving ? t('common:states.saving') : t('common:actions.saveChanges')}
          </Button>
        </div>
      </Card>

      <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
        <div className="space-y-2">
          <h2 className="text-lg font-semibold text-zinc-900">{t('settings:settings.companyDefaultLanguage')}</h2>
          <p className="text-sm text-zinc-500">
            {t('settings:settings.pdfsFollowAppLanguage')}
          </p>
        </div>
        <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-2">
            <label className="text-sm font-medium text-zinc-700" htmlFor="company-language">
              {t('settings:settings.defaultLanguage')}
            </label>
            <select
              id="company-language"
              value={companyLanguage}
              onChange={(event) => setCompanyLanguage(event.target.value as 'hr' | 'en')}
              className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-700"
              disabled={loading}
            >
              <option value="hr">Hrvatski (hr)</option>
              <option value="en">English (en)</option>
            </select>
          </div>
          <Button
            onClick={async () => {
              setLanguageSaving(true)
              try {
                const response = await updateCompanySettings({ default_language: companyLanguage })
                setCompanyLanguage(response.default_language)
                toast.success(t('settings:settings.companyLanguageUpdated'))
              } catch (err) {
                toast.error(err instanceof Error ? err.message : t('settings:settings.failedUpdateCompanyLanguage'))
              } finally {
                setLanguageSaving(false)
              }
            }}
            disabled={languageSaving || loading}
          >
            {languageSaving ? t('common:states.saving') : t('settings:settings.saveLanguage')}
          </Button>
        </div>
      </Card>

      <Card className="rounded-xl border border-zinc-200 p-6 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-zinc-900">{t('settings:settings.emailNotifications')}</h2>
            <p className="text-sm text-zinc-500">
              {t('settings:settings.enableSendingEmailNotificationsAll')}
            </p>
          </div>
          <Badge
            className={
              smtpConfigured
                ? 'border-emerald-200 bg-emerald-100 text-emerald-700'
                : 'border-amber-200 bg-amber-100 text-amber-700'
            }
          >
            {smtpConfigured ? t('settings:settings.smtpConfigured') : t('settings:settings.smtpNotConfigured')}
          </Badge>
        </div>

        <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <label className="flex items-center gap-3 text-sm text-zinc-700" htmlFor="email-enabled">
            <input
              id="email-enabled"
              type="checkbox"
              className="h-5 w-5 rounded border-zinc-300 text-zinc-900"
              checked={emailEnabled}
              onChange={(event) => {
                const next = event.target.checked
                setEmailEnabled(next)
                updateEmail.mutate(next, {
                  onSuccess: () => {
                    toast.success(t('settings:settings.emailSettingsUpdated'))
                  },
                  onError: (err) => {
                    setEmailEnabled(!next)
                    toast.error(err instanceof Error ? err.message : t('settings:settings.failedSaveSettings'))
                  },
                })
              }}
              disabled={emailLoading || updateEmail.isPending}
            />
            {t('settings:settings.enableCompanyEmailNotifications')}
          </label>

          <div className="flex flex-col items-start gap-2 sm:items-end">
            <Button
              variant="outline"
              onClick={async () => {
                try {
                  await sendTest.mutateAsync()
                  toast.success(t('settings:settings.testEmailQueued'))
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : t('settings:settings.couldNotSendTestEmail'))
                }
              }}
              disabled={!smtpConfigured || !emailEnabled || sendTest.isPending}
            >
              {t('settings:settings.sendTestEmail')}
            </Button>
            <span className="text-xs text-zinc-500">{t('settings:settings.testEmailQueuedDelivery')}</span>
          </div>
        </div>
      </Card>

      <ImportSettingsCard />

      <DataExportCard />

      <CompanyEditModal open={companyEditOpen} company={company ?? null} onOpenChange={setCompanyEditOpen} />
      <CreateCompanyModal
        open={createCompanyOpen}
        pending={creatingCompany}
        onOpenChange={setCreateCompanyOpen}
        onCreate={async (name) => {
          setCreatingCompany(true)
          try {
            await createCompany({ name })
            await Promise.all([fetchCompanies(), fetchSession()])
            await queryClient.invalidateQueries({ queryKey: ['billing'] })
            toast.success(t('settings:settings.newCompanyHasBeenCreated'))
            setCreateCompanyOpen(false)
          } catch (err) {
            toast.error(err instanceof Error ? err.message : t('settings:settings.failedCreateCompany'))
          } finally {
            setCreatingCompany(false)
          }
        }}
      />
    </div>
  )
}

export default Settings
