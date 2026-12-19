import { CREDITS_PAGE_READ, ForbiddenError, meetsAdminPermissionRequirement } from '@bike4mind/common';
import { z } from 'zod';
import { isCountryCode } from '../../analytics/countryCode';
import { ACQUISITION_FOLDED_FIELD_LIMIT } from '../../lib/subscriptions/acquisitionLimits';
import type { AdminUserListItem } from './adminUserProjection';
import type { EmailDomainGroup } from './signupAnomaly';
import { USER_AI_VERDICT_FILTERS } from './aiAdvisory';

/**
 * The admin users list's filter contract, shared by the list page, GET /api/admin/users and the
 * bulk endpoint's "all matching" target, so a bulk action re-resolves exactly the rows the admin saw.
 * Pure and React-free: the server imports it.
 */

export const USER_STATUS_FILTERS = ['active', 'suspended', 'restricted'] as const;
/** A user's plan from live subscriptions, their own or an organization's (adminUserPlans.ts); never `level`. */
export const USER_PLAN_FILTERS = ['paid', 'comped', 'free'] as const;
export type AdminUserPlan = (typeof USER_PLAN_FILTERS)[number];
// The Plan filter matched the legacy `level` field before it read subscriptions; old links and saved
// views still carry those values. The other levels have no plan meaning: a request or saved-view write
// carrying one fails validation, and an already stored view drops it (readStoredSavedView in
// apps/client adminSavedViews.ts).
const LEGACY_PLAN_FILTERS = new Map<unknown, AdminUserPlan>([
  ['PaidUser', 'paid'],
  ['DemoUser', 'free'],
]);
export const fromLegacyPlanFilter = (value: unknown): unknown => LEGACY_PLAN_FILTERS.get(value) ?? value;
export const RETIRED_PLAN_FILTERS: ReadonlySet<unknown> = new Set(['VIPUser', 'ManagerUser', 'AdminUser']);

/** Plans are read from subscriptions, so they need the same permission as the other subscription reads. */
export const canReadUserPlans = (viewer: Parameters<typeof meetsAdminPermissionRequirement>[0]): boolean =>
  meetsAdminPermissionRequirement(viewer, CREDITS_PAGE_READ);

export function assertCanFilterByPlan(filter: { plan?: AdminUserPlan }, canReadPlans: boolean): void {
  if (filter.plan && !canReadPlans) {
    throw new ForbiddenError('Filtering by plan needs permission to read subscriptions.');
  }
}
/** `email` means no external identity provider. */
export const USER_SIGNUP_METHOD_FILTERS = ['email', 'google', 'github', 'facebook', 'apple', 'okta', 'saml'] as const;
export const USER_SIGNED_UP_FILTERS = ['hour', 'day', 'week', 'month'] as const;
export const USER_RISK_FILTERS = ['high', 'medium', 'low'] as const;
export const YES_NO_FILTERS = ['yes', 'no'] as const;
/** The real-signup verdict the analytics charts split on: real (stored and filtered as `legit`) or suspected. */
export const USER_VERDICT_FILTERS = ['suspected', 'legit'] as const;
/** Activation funnel steps in order; a filter on one selects users who reached it and not the next. */
export const USER_FUNNEL_STEP_FILTERS = ['signedUp', 'firstAction', 'cameBack', 'paid'] as const;
export type UserFunnelStep = (typeof USER_FUNNEL_STEP_FILTERS)[number];
export const USER_ACQUISITION_TOUCH_FILTERS = ['first', 'last'] as const;
export const USER_ACQUISITION_WINDOW_FILTERS = ['7', '30', '90'] as const;
const acquisitionPart = z.string().trim().min(1).max(ACQUISITION_FOLDED_FIELD_LIMIT);

/** The Country filter's value for users with no usable sign-in or signup country (ANALYTICS_UNKNOWN_COUNTRY). */
export const COUNTRY_FILTER_UNKNOWN = 'unknown';

export const SIGNUP_CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export const ADMIN_USERS_SORT_FIELDS = ['createdAt', 'name', 'currentCredits', 'lastActiveAt'] as const;
export type AdminUsersSortField = (typeof ADMIN_USERS_SORT_FIELDS)[number];

/** Milliseconds per `signedUp` window. */
export const SIGNED_UP_WINDOW_MS: Record<(typeof USER_SIGNED_UP_FILTERS)[number], number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
};

/** Accounts younger than this read as New rather than Active. */
export const NEW_ACCOUNT_WINDOW_MS = SIGNED_UP_WINDOW_MS.week;

/**
 * Signup assessment bands as risk. The band is the only stored per-account risk signal today; a
 * missing assessment is no signal, not low risk.
 */
export const RISK_BAND: Record<(typeof USER_RISK_FILTERS)[number], 'review' | 'reduced' | 'full'> = {
  high: 'review',
  medium: 'reduced',
  low: 'full',
};

const DAY_MS = 86_400_000;
/**
 * Longest created window `verdict` and `funnelStep` accept: both classify every signup in it live, and a
 * monthly bucket of the 12-month analytics chart has to fit.
 */
export const COHORT_WINDOW_MAX_DAYS = 93;
/** Longest `activeFrom`..`activeTo` span, both ends inclusive. */
export const ACTIVE_WINDOW_MAX_DAYS = 366;

/** A UTC day as analytics_user_days stores it (`YYYY-MM-DD`), and a real calendar date. */
export const isUtcDay = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
};

const utcDay = z.string().refine(isUtcDay, 'Must be a UTC day as YYYY-MM-DD');

// Routes pass this as qs's arrayLimit too: past qs's default of 20, a list parses as an object.
export const ADMIN_USERS_LIST_MAX = 50;

// A query string carries a one-item list as a bare string.
const stringList = z.preprocess(
  value => (typeof value === 'string' ? [value] : value),
  z.array(z.string().max(200)).max(ADMIN_USERS_LIST_MAX)
);

/** The filter fields without the cross-field rules; extend this, then apply refineAdminUsersFilter. */
export const AdminUsersFilterFieldsSchema = z.object({
  search: z.string().trim().max(500).optional(),
  orgSearch: stringList.optional(),
  tags: stringList.optional(),
  status: z.enum(USER_STATUS_FILTERS).optional(),
  plan: z.preprocess(fromLegacyPlanFilter, z.enum(USER_PLAN_FILTERS)).optional(),
  emailDomain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9.-]{1,253}$/, 'Not a valid domain')
    .optional(),
  signupMethod: z.enum(USER_SIGNUP_METHOD_FILTERS).optional(),
  verified: z.enum(YES_NO_FILTERS).optional(),
  hasApiKey: z.enum(YES_NO_FILTERS).optional(),
  // An absent flag reads as no.
  isInternal: z.enum(YES_NO_FILTERS).optional(),
  isSynthetic: z.enum(YES_NO_FILTERS).optional(),
  signedUp: z.enum(USER_SIGNED_UP_FILTERS).optional(),
  risk: z.enum(USER_RISK_FILTERS).optional(),
  // A created-at window from the signup chart; the end is exclusive.
  createdFrom: z.string().datetime().optional(),
  createdTo: z.string().datetime().optional(),
  // Classified live over the created window, which both need.
  verdict: z.enum(USER_VERDICT_FILTERS).optional(),
  funnelStep: z.enum(USER_FUNNEL_STEP_FILTERS).optional(),
  // An Analytics acquisition row: signups whose first or last campaign touch is the source/medium/campaign
  // (absent medium or campaign means none), or that carry no touch; acqConverted keeps those who paid.
  acqTouch: z.enum(USER_ACQUISITION_TOUCH_FILTERS).optional(),
  acqSource: acquisitionPart.optional(),
  acqMedium: acquisitionPart.optional(),
  acqCampaign: acquisitionPart.optional(),
  acqUnattributed: z.literal('true').optional(),
  acqConverted: z.literal('true').optional(),
  acqWindow: z.enum(USER_ACQUISITION_WINDOW_FILTERS).optional(),
  // Accounts the AI advisory currently flags (see listAiAbuseAdvisories); needs no window of its own.
  aiVerdict: z.enum(USER_AI_VERDICT_FILTERS).optional(),
  // Holders of one admin role (AdminRole id, b4m-core/common adminRoles.ts).
  adminRole: z
    .string()
    .regex(/^[0-9a-f]{24}$/i, 'Expected an id')
    .transform(id => id.toLowerCase())
    .optional(),
  // Accounts that signed up through one OAuth client (its client id, b4m_<slug>_<8 hex>).
  signupClient: z.string().trim().regex(SIGNUP_CLIENT_ID_PATTERN, 'Not a valid client id').optional(),
  // Where the user last signed in (last 90 days), else where they signed up: an ISO alpha-2 code or `unknown`.
  country: z
    .string()
    .refine(value => value === COUNTRY_FILTER_UNKNOWN || isCountryCode(value), 'Not a country code')
    .optional(),
  // UTC days with AI activity, both ends inclusive; set together.
  activeFrom: utcDay.optional(),
  activeTo: utcDay.optional(),
  // User.lastActiveAt and User.firstValueAt windows, distinct from the AI-activity window above; the end
  // is exclusive and both ends are set together.
  lastActiveFrom: z.string().datetime().optional(),
  lastActiveTo: z.string().datetime().optional(),
  firstValueFrom: z.string().datetime().optional(),
  firstValueTo: z.string().datetime().optional(),
});

export const ADMIN_USERS_DATE_RANGES = [
  ['lastActiveFrom', 'lastActiveTo'],
  ['firstValueFrom', 'firstValueTo'],
] as const;

/** Rules across fields, shared by every schema built on AdminUsersFilterFieldsSchema. */
export function refineAdminUsersFilter(filter: z.infer<typeof AdminUsersFilterFieldsSchema>, ctx: z.RefinementCtx) {
  const cohortKeys = (['verdict', 'funnelStep', 'acqSource', 'acqUnattributed'] as const).filter(
    key => filter[key] !== undefined
  );
  if (filter.acqSource !== undefined && filter.acqUnattributed !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['acqUnattributed'], message: 'acqUnattributed excludes acqSource' });
  }
  if (filter.acqSource === undefined && filter.acqUnattributed === undefined) {
    for (const key of ['acqTouch', 'acqMedium', 'acqCampaign', 'acqConverted', 'acqWindow'] as const) {
      if (filter[key] !== undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} needs acqSource or acqUnattributed` });
      }
    }
  }
  if (filter.acqUnattributed !== undefined) {
    for (const key of ['acqMedium', 'acqCampaign'] as const) {
      if (filter[key] !== undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} excludes acqUnattributed` });
      }
    }
  }
  if (cohortKeys.length > 0) {
    if (!filter.createdFrom || !filter.createdTo) {
      for (const key of cohortKeys) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} needs both createdFrom and createdTo` });
      }
    } else {
      const span = Date.parse(filter.createdTo) - Date.parse(filter.createdFrom);
      if (span <= 0 || span > COHORT_WINDOW_MAX_DAYS * DAY_MS) {
        ctx.addIssue({
          code: 'custom',
          path: ['createdTo'],
          message: `With ${cohortKeys.join(' or ')}, the created window must end after it starts and span at most ${COHORT_WINDOW_MAX_DAYS} days`,
        });
      }
    }
  }
  for (const [fromKey, toKey] of ADMIN_USERS_DATE_RANGES) {
    const from = filter[fromKey];
    const to = filter[toKey];
    if (from === undefined && to === undefined) continue;
    if (from === undefined || to === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [from === undefined ? fromKey : toKey],
        message: `${fromKey} and ${toKey} must be set together`,
      });
    } else if (!(Date.parse(to) > Date.parse(from))) {
      ctx.addIssue({ code: 'custom', path: [toKey], message: `${toKey} must be after ${fromKey}` });
    }
  }
  if (filter.activeFrom === undefined && filter.activeTo === undefined) return;
  if (filter.activeFrom === undefined || filter.activeTo === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: [filter.activeFrom === undefined ? 'activeFrom' : 'activeTo'],
      message: 'activeFrom and activeTo must be set together',
    });
    return;
  }
  // The field check already reported a malformed day; zod still runs this refinement.
  if (!isUtcDay(filter.activeFrom) || !isUtcDay(filter.activeTo)) return;
  const days = (Date.parse(filter.activeTo) - Date.parse(filter.activeFrom)) / DAY_MS + 1;
  if (days < 1) {
    ctx.addIssue({ code: 'custom', path: ['activeTo'], message: 'activeTo must not be before activeFrom' });
  } else if (days > ACTIVE_WINDOW_MAX_DAYS) {
    ctx.addIssue({
      code: 'custom',
      path: ['activeTo'],
      message: `The active window may span at most ${ACTIVE_WINDOW_MAX_DAYS} days`,
    });
  }
}

export const AdminUsersFilterSchema = AdminUsersFilterFieldsSchema.superRefine(refineAdminUsersFilter);
export type AdminUsersFilter = z.infer<typeof AdminUsersFilterSchema>;

export const ADMIN_USERS_PAGE_SIZES = [25, 50, 100] as const;

const pageSize = z.coerce
  .number()
  .int()
  .refine(value => (ADMIN_USERS_PAGE_SIZES as readonly number[]).includes(value), 'Page size must be 25, 50 or 100');

/** GET /api/admin/users. `groupBy=emailDomain` returns domain groups for the filter instead of a page. */
export const AdminUsersQuerySchema = AdminUsersFilterFieldsSchema.extend({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: pageSize.default(25),
  sortField: z.enum(ADMIN_USERS_SORT_FIELDS).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  groupBy: z.enum(['emailDomain']).optional(),
}).superRefine(refineAdminUsersFilter);

export type AdminUsersListParams = Omit<z.infer<typeof AdminUsersQuerySchema>, 'groupBy'>;

/** A list row: the admin projection plus figures computed for the page's users only. */
export type AdminUsersListRow = AdminUserListItem & {
  /** The first identity provider the account was linked to, or `email`. */
  signupMethod: string;
  apiKeyCount: number;
  /** Credits used in the last 30 days (usage ledger rows), or null when the ledger read failed. */
  spend30d: number | null;
  /** Null when the subscription read failed. */
  plan: AdminUserPlan | null;
};

export type AdminUsersListResponse = {
  users: AdminUsersListRow[];
  totalUsers: number;
  page: number;
  totalPages: number;
};

export type AdminUsersDomainGroupsResponse = {
  groups: EmailDomainGroup[];
  groupsTruncated: boolean;
  keysTruncated: boolean;
};

/** Counts behind the page header and the built-in saved views. */
export type AdminUsersSummary = {
  total: number;
  activeThisWeek: number;
  views: { newThisWeek: number; highRisk: number; suspended: number };
};
