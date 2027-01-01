import { INVITE_CENTER_SEARCH_PARSERS, INVITE_CENTER_TAB_PARAMS, type InviteCenterSearch } from './inviteCenterSearch';
import { INTEGRATION_DEMAND_TAB_PARAMS } from './integrationDemandSearch';
import { SIGNUP_RISK_REVIEW_TAB_PARAMS } from './signupRiskReviewSearch';
import { DLQ_TAB_PARAMS } from './dlqSearch';
import {
  ADMIN_EMAIL_MARKETING_TAB_SLUG,
  EMAIL_MARKETING_SEARCH_PARSERS,
  EMAIL_MARKETING_TAB_PARAMS,
  type EmailMarketingSearch,
} from './email/emailMarketingSearch';
import { ANALYTICS_TAB_PARAMS } from './Analytics/analyticsTabSearch';
import { EVENTS_TAB_PARAMS } from './EventMetrics/eventsTabSearch';
import { CAMPAIGN_WATCH_SEARCH_PARAM, SHADOW_DETECTION_TAB_PARAMS } from './shadowDetectionSearch';
import { STRIPE_DISPUTE_TAB_PARAMS } from './stripeDisputeSearch';
import { RADAR_REVIEW_TAB_PARAMS } from './paymentReviewSearch';
import { ADMIN_RATE_LIMITS_TAB_SLUG, RATE_LIMITS_TAB_PARAMS } from './RateLimits/rateLimitsSearch';
import {
  CREDIT_TAB_PARAM,
  CREDIT_TAB_SEARCH_PARSERS,
  SIDE_APP_PARAM,
  type CreditTabSearch,
} from './CreditAnalysis/creditTabSearch';
import { MODEL_METRICS_TAB_PARAMS } from './ModelMetrics/modelMetricsSearch';
import { ADMIN_SPEND_EXPLORER_TAB_SLUG, SPEND_EXPLORER_TAB_PARAMS } from './SpendExplorer/spendExplorerSearch';
import {
  ADMIN_INTEGRATION_HEALTH_TAB_SLUG,
  INTEGRATION_HEALTH_TAB_PARAMS,
} from './IntegrationHealth/integrationHealthSearch';
import {
  ADMIN_SPACES_TAB_SLUG,
  SPACES_SEARCH_PARSERS,
  SPACES_TAB_PARAMS,
  type SpacesSearch,
} from './Spaces/spacesTabSearch';
import { AUDIT_SUMMARY_WINDOW_PARAM } from './AuditLog/auditLogTabSearch';
import { SIGNUP_DOMAIN_HOLDS_TAB_PARAMS } from './signupDomainHoldsSearch';
import {
  SECURITY_DASHBOARD_SEARCH_PARSERS,
  SECURITY_DASHBOARD_TAB_PARAMS,
  type SecurityDashboardSearch,
} from './securityDashboardSearch';
import {
  ADMIN_AUDIT_LOG_TAB_SLUG,
  ADMIN_DLQ_REPLAY_TAB_SLUG,
  ADMIN_FEEDBACK_TAB_SLUG,
  ADMIN_MODERATION_INCIDENTS_TAB_SLUG,
  ADMIN_PAYMENT_REVIEWS_TAB_SLUG,
  ADMIN_SHADOW_DETECTIONS_TAB_SLUG,
  ADMIN_TAB_PARAM,
  ADMIN_USERS_TAB_SLUG,
  ADMIN_SETTINGS_SECTION_PARAM,
  ADMIN_SETTINGS_TAB_SLUG,
  ADMIN_SETTING_KEY_PARAM,
  AUDIT_ENTRY_ID_PARAM,
  AuditLogFiltersSchema,
  MODERATION_INCIDENT_ID_PARAM,
  type AuditLogFilters,
} from '@bike4mind/common';
import { optionalStringSearchValue } from '@client/app/utils/optionalStringSearchValue';
import { parseObjectId } from './adminSearchValues';
import { FEEDBACK_SEARCH_PARSERS, FEEDBACK_TAB_PARAMS, type FeedbackSearch } from './Feedback/feedbackTabSearch';
import {
  DEFAULT_USERS_PARAMS,
  USERS_SEARCH_PARSERS,
  parseCountry,
  USERS_TAB_PARAMS,
  usersViewToSearch,
  type UsersSearch,
} from './Users/usersTabSearch';
import {
  WEBHOOK_AUDIT_LOGS_SEARCH_PARSERS,
  WEBHOOK_AUDIT_LOGS_TAB_PARAMS,
  type WebhookAuditLogsSearch,
} from './WebhookAuditLogs/webhookAuditLogsTabSearch';
import { MODEL_LOGS_SEARCH_PARSERS, MODEL_LOGS_TAB_PARAMS, type ModelLogsSearch } from './modelLogsTabSearch';
import { MODELS_SEARCH_PARSERS, MODELS_TAB_PARAMS, MODELS_TAB_SLUG, type ModelsSearch } from './Models/modelsSearch';
import {
  ADMIN_ORGANIZATIONS_TAB_SLUG,
  ORGS_SEARCH_PARSERS,
  ORGS_TAB_PARAMS,
  type OrganizationsSearch,
} from './organizationsTabSearch';
import {
  ADMIN_REVENUE_TAB_SLUG,
  REVENUE_SEARCH_PARSERS,
  REVENUE_TAB_PARAMS,
  type RevenueSearch,
} from './Revenue/revenueTabSearch';
import {
  ADMIN_SUBSCRIPTIONS_TAB_SLUG,
  SUBSCRIPTIONS_SEARCH_PARSERS,
  SUBSCRIPTIONS_TAB_PARAMS,
  type SubscriptionsSearch,
} from './Subscriptions/subscriptionsTabSearch';

/**
 * Which `/admin` search params belong to which tab, read by both `validateSearch` (router.tsx) and
 * the tab-switch rebuild (useAdminTabUrlSync.ts). Kept free of AdminTab and the sidebar config,
 * which drag every admin icon into router.tsx's eager import.
 */

export { ADMIN_SETTINGS_TAB_SLUG, ADMIN_SETTINGS_SECTION_PARAM, ADMIN_SETTING_KEY_PARAM };
export const ADMIN_SETTINGS_SEARCH_PARAM = 'q';
// Slugs that are not in @bike4mind/common, shared with adminTabSlugs.ts.
export const ADMIN_WEBHOOK_AUDIT_LOGS_TAB_SLUG = 'webhook-audit-logs';
export const ADMIN_MODEL_LOGS_TAB_SLUG = 'model-logs';
export const ADMIN_MODEL_METRICS_TAB_SLUG = 'model-metrics';
export const ADMIN_INTEGRATION_DEMAND_TAB_SLUG = 'integration-demand';
export const ADMIN_SIGNUP_RISK_REVIEW_TAB_SLUG = 'signup-risk-review';
export const ADMIN_ANALYTICS_TAB_SLUG = 'analytics';
export const ADMIN_EVENTS_TAB_SLUG = 'event-metrics';
export const ADMIN_SECURITY_DASHBOARD_TAB_SLUG = 'security-dashboard';
export const ADMIN_SIGNUP_DOMAIN_HOLDS_TAB_SLUG = 'signup-domain-holds';
export const ADMIN_WAITLIST_TAB_SLUG = 'waitlist';
export const ADMIN_STRIPE_DISPUTES_TAB_SLUG = 'disputes';
export {
  ADMIN_PAYMENT_REVIEWS_TAB_SLUG,
  ADMIN_SHADOW_DETECTIONS_TAB_SLUG,
  ADMIN_INTEGRATION_HEALTH_TAB_SLUG,
  ADMIN_ORGANIZATIONS_TAB_SLUG,
  ADMIN_RATE_LIMITS_TAB_SLUG,
  ADMIN_REVENUE_TAB_SLUG,
  ADMIN_SUBSCRIPTIONS_TAB_SLUG,
};

const EMERGENCY_ACCESS_PARAM = 'emergency_access';

const AUDIT_LOG_FILTER_PARAMS = Object.keys(AuditLogFiltersSchema.shape) as Array<keyof AuditLogFilters>;

/** Console-wide params: they survive every tab change. */
export const ADMIN_GLOBAL_PARAMS = [EMERGENCY_ACCESS_PARAM, ADMIN_TAB_PARAM] as const;

/**
 * Tab slug -> the params that tab owns; each key has exactly one owner (tested). These URLs get
 * shared and copied into login redirects, so never register tokens, form fields, setting values, or
 * a search over user records. Admin Settings' `q` is fine: it searches config, not people; the Users,
 * Feedback, Model Logs, Organizations, Subscriptions, Revenue (payments) and Risk review tabs' free-text searches are left out for
 * exactly that reason.
 */
export const ADMIN_TAB_PARAMS = {
  [ADMIN_SPEND_EXPLORER_TAB_SLUG]: SPEND_EXPLORER_TAB_PARAMS,
  'credit-analytics': [
    'creditView',
    CREDIT_TAB_PARAM,
    SIDE_APP_PARAM,
    'economyFrom',
    'economyTo',
    'economyOwner',
    'economyFlow',
  ],
  [ADMIN_USERS_TAB_SLUG]: USERS_TAB_PARAMS,
  [ADMIN_FEEDBACK_TAB_SLUG]: FEEDBACK_TAB_PARAMS,
  [ADMIN_AUDIT_LOG_TAB_SLUG]: [...AUDIT_LOG_FILTER_PARAMS, AUDIT_ENTRY_ID_PARAM, AUDIT_SUMMARY_WINDOW_PARAM],
  [ADMIN_SETTINGS_TAB_SLUG]: [ADMIN_SETTINGS_SECTION_PARAM, ADMIN_SETTINGS_SEARCH_PARAM, ADMIN_SETTING_KEY_PARAM],
  [ADMIN_WEBHOOK_AUDIT_LOGS_TAB_SLUG]: WEBHOOK_AUDIT_LOGS_TAB_PARAMS,
  [ADMIN_MODEL_LOGS_TAB_SLUG]: MODEL_LOGS_TAB_PARAMS,
  [ADMIN_INTEGRATION_DEMAND_TAB_SLUG]: INTEGRATION_DEMAND_TAB_PARAMS,
  [ADMIN_ORGANIZATIONS_TAB_SLUG]: ORGS_TAB_PARAMS,
  [ADMIN_SPACES_TAB_SLUG]: SPACES_TAB_PARAMS,
  [ADMIN_SUBSCRIPTIONS_TAB_SLUG]: SUBSCRIPTIONS_TAB_PARAMS,
  [ADMIN_REVENUE_TAB_SLUG]: [
    ...REVENUE_TAB_PARAMS,
    'paymentReview',
    'paymentDays',
    'paymentState',
    'paymentOwner',
    'paymentCursor',
    'paymentSource',
  ],
  [ADMIN_SIGNUP_RISK_REVIEW_TAB_SLUG]: SIGNUP_RISK_REVIEW_TAB_PARAMS,
  [ADMIN_ANALYTICS_TAB_SLUG]: ANALYTICS_TAB_PARAMS,
  [ADMIN_EVENTS_TAB_SLUG]: EVENTS_TAB_PARAMS,
  [ADMIN_SECURITY_DASHBOARD_TAB_SLUG]: SECURITY_DASHBOARD_TAB_PARAMS,
  [ADMIN_SHADOW_DETECTIONS_TAB_SLUG]: SHADOW_DETECTION_TAB_PARAMS,
  [ADMIN_SIGNUP_DOMAIN_HOLDS_TAB_SLUG]: SIGNUP_DOMAIN_HOLDS_TAB_PARAMS,
  [ADMIN_MODERATION_INCIDENTS_TAB_SLUG]: [MODERATION_INCIDENT_ID_PARAM],
  [ADMIN_WAITLIST_TAB_SLUG]: INVITE_CENTER_TAB_PARAMS,
  [ADMIN_STRIPE_DISPUTES_TAB_SLUG]: STRIPE_DISPUTE_TAB_PARAMS,
  [ADMIN_PAYMENT_REVIEWS_TAB_SLUG]: RADAR_REVIEW_TAB_PARAMS,
  [ADMIN_MODEL_METRICS_TAB_SLUG]: MODEL_METRICS_TAB_PARAMS,
  [ADMIN_RATE_LIMITS_TAB_SLUG]: RATE_LIMITS_TAB_PARAMS,
  [MODELS_TAB_SLUG]: MODELS_TAB_PARAMS,
  [ADMIN_DLQ_REPLAY_TAB_SLUG]: DLQ_TAB_PARAMS,
  [ADMIN_INTEGRATION_HEALTH_TAB_SLUG]: INTEGRATION_HEALTH_TAB_PARAMS,
  [ADMIN_EMAIL_MARKETING_TAB_SLUG]: EMAIL_MARKETING_TAB_PARAMS,
} as const satisfies Readonly<Record<string, readonly string[]>>;

type AdminTabParam = (typeof ADMIN_TAB_PARAMS)[keyof typeof ADMIN_TAB_PARAMS][number];
type AdminSearchParam = (typeof ADMIN_GLOBAL_PARAMS)[number] | AdminTabParam;

// Record ids a tab interpolates into an API path; anything else in the URL opens no record.
const RECORD_ID_SEARCH_PARSERS = {
  [AUDIT_ENTRY_ID_PARAM]: parseObjectId,
  [MODERATION_INCIDENT_ID_PARAM]: parseObjectId,
  [CAMPAIGN_WATCH_SEARCH_PARAM]: parseObjectId,
} as const;

type TypedAdminSearch = UsersSearch &
  FeedbackSearch &
  WebhookAuditLogsSearch &
  ModelLogsSearch &
  OrganizationsSearch &
  SpacesSearch &
  SubscriptionsSearch &
  RevenueSearch &
  SecurityDashboardSearch &
  InviteCenterSearch &
  ModelsSearch &
  CreditTabSearch &
  EmailMarketingSearch;

/** Params with a typed parser; every other registered param is an optional string. */
export type AdminSearch = Partial<Record<Exclude<AdminSearchParam, keyof TypedAdminSearch>, string>> & TypedAdminSearch;

// A Map so a key read from the registry can never resolve to an inherited object member.
const TYPED_PARAM_PARSERS: ReadonlyMap<string, (value: unknown, search: Record<string, unknown>) => unknown> = new Map(
  Object.entries({
    ...USERS_SEARCH_PARSERS,
    ...FEEDBACK_SEARCH_PARSERS,
    ...WEBHOOK_AUDIT_LOGS_SEARCH_PARSERS,
    ...MODEL_LOGS_SEARCH_PARSERS,
    ...ORGS_SEARCH_PARSERS,
    ...SPACES_SEARCH_PARSERS,
    ...SUBSCRIPTIONS_SEARCH_PARSERS,
    ...REVENUE_SEARCH_PARSERS,
    ...SECURITY_DASHBOARD_SEARCH_PARSERS,
    ...INVITE_CENTER_SEARCH_PARSERS,
    ...MODELS_SEARCH_PARSERS,
    ...CREDIT_TAB_SEARCH_PARSERS,
    ...EMAIL_MARKETING_SEARCH_PARSERS,
    ...RECORD_ID_SEARCH_PARSERS,
  })
);

const parseAdminSearchValue = (key: AdminSearchParam, search: Record<string, unknown>): unknown =>
  (TYPED_PARAM_PARSERS.get(key) ?? optionalStringSearchValue)(search[key], search);

// A Map for the same reason as adminTabSlugs.ts: the slug comes from the query string, and an
// object lookup would resolve `?tab=constructor` to an inherited member.
const PARAMS_BY_TAB_SLUG: ReadonlyMap<string, readonly AdminTabParam[]> = new Map(Object.entries(ADMIN_TAB_PARAMS));

const ALL_ADMIN_SEARCH_PARAMS: readonly AdminSearchParam[] = [
  ...ADMIN_GLOBAL_PARAMS,
  ...Object.values(ADMIN_TAB_PARAMS).flat(),
];

/**
 * The admin route's `validateSearch`. Every registered key is declared (absent ones as undefined),
 * so each tab's params are typed and survive validation.
 */
export function parseAdminSearch(search: Record<string, unknown>): AdminSearch {
  return Object.fromEntries(
    ALL_ADMIN_SEARCH_PARAMS.map(key => [key, parseAdminSearchValue(key, search)])
  ) as AdminSearch;
}

/**
 * The search to write when the console switches to `slug`: the console-wide params plus only that
 * tab's own, so the previous tab's state and stray params (a leftover login redirectTo) are dropped.
 * Every other registered key is set to undefined rather than omitted, so it is removed from the URL.
 */
export function adminSearchForTab(previous: Record<string, unknown>, slug: string): AdminSearch {
  const kept = new Set<string>([...ADMIN_GLOBAL_PARAMS, ...(PARAMS_BY_TAB_SLUG.get(slug) ?? [])]);
  const search = Object.fromEntries(
    ALL_ADMIN_SEARCH_PARAMS.map(key => [key, kept.has(key) ? parseAdminSearchValue(key, previous) : undefined])
  ) as AdminSearch;
  return { ...search, [ADMIN_TAB_PARAM]: slug };
}

/** The `/admin` search for the Users tab filtered to one country (an ISO code or `unknown`), every other Users filter cleared. */
export function usersCountrySearch(previous: Record<string, unknown>, country: string): AdminSearch {
  return {
    ...adminSearchForTab(previous, ADMIN_USERS_TAB_SLUG),
    ...usersViewToSearch({ ...DEFAULT_USERS_PARAMS, country: parseCountry(country) }),
  } as AdminSearch;
}

/** The `/admin` search that opens one email campaign's detail at its Reward section. */
export function campaignRewardSearch(previous: Record<string, unknown>, campaignId: string): AdminSearch {
  return {
    ...adminSearchForTab(previous, ADMIN_EMAIL_MARKETING_TAB_SLUG),
    emailView: 'campaigns',
    emailCampaign: campaignId,
    campaignSection: 'reward',
  };
}
