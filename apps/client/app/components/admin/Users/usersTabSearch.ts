import { ACQUISITION_FOLDED_FIELD_LIMIT } from '@bike4mind/server-utils/lib/subscriptions/acquisitionLimits';
import { ADMIN_TAB_PARAM, ADMIN_USERS_TAB_SLUG, USER_ID_PARAM } from '@bike4mind/common';
import {
  ADMIN_USERS_PAGE_SIZES,
  COUNTRY_FILTER_UNKNOWN,
  ADMIN_USERS_SORT_FIELDS,
  fromLegacyPlanFilter,
  isUtcDay,
  SIGNUP_CLIENT_ID_PATTERN,
  USER_FUNNEL_STEP_FILTERS,
  USER_PLAN_FILTERS,
  USER_RISK_FILTERS,
  USER_SIGNED_UP_FILTERS,
  USER_SIGNUP_METHOD_FILTERS,
  USER_STATUS_FILTERS,
  USER_VERDICT_FILTERS,
  YES_NO_FILTERS,
  type AdminUsersFilter,
  type AdminUsersSortField,
  USER_ACQUISITION_TOUCH_FILTERS,
  USER_ACQUISITION_WINDOW_FILTERS,
} from '@bike4mind/server-utils/app/utils/adminUsersFilter';
import { isCountryCode } from '@bike4mind/server-utils/analytics/countryCode';
import { oneOf, parseObjectId, parsePage, parseStringList, toNumber } from '../adminSearchValues';
import { USER_AI_VERDICT_FILTERS } from '@bike4mind/server-utils/app/utils/aiAdvisory';

/**
 * The Users tab's `/admin` search params and their coercion. Pure and React-free: adminTabParams.ts
 * (and through it router.tsx's eager import) reads it. The free-text `search` box is deliberately
 * absent - it usually holds an email, and these URLs get shared and copied into login redirects.
 */

export const PAGE_LIMIT_OPTIONS: readonly number[] = ADMIN_USERS_PAGE_SIZES;

const SORT_ORDERS = ['asc', 'desc'] as const;

/** The list view: everything but the free-text search. */
export type UsersListView = Omit<AdminUsersFilter, 'search'> & {
  page: number;
  limit: number;
  sortField: AdminUsersSortField;
  sortOrder: (typeof SORT_ORDERS)[number];
  orgSearch: string[];
  tags: string[];
  groupBy?: 'emailDomain';
};
export type UsersListParams = UsersListView & { search: string };

export const DEFAULT_USERS_PARAMS: UsersListParams = {
  page: 1,
  limit: 25,
  search: '',
  sortField: 'createdAt',
  sortOrder: 'desc',
  orgSearch: ['all'],
  tags: [],
};

/** The single-choice filters: list param -> URL param. */
export const USERS_FILTER_PARAMS = {
  status: 'status',
  plan: 'plan',
  emailDomain: 'domain',
  signupMethod: 'method',
  verified: 'verified',
  hasApiKey: 'keys',
  isInternal: 'internal',
  isSynthetic: 'synthetic',
  lastActiveFrom: 'lastActiveFrom',
  lastActiveTo: 'lastActiveTo',
  firstValueFrom: 'firstValueFrom',
  firstValueTo: 'firstValueTo',
  signedUp: 'signedUp',
  risk: 'risk',
  createdFrom: 'createdFrom',
  createdTo: 'createdTo',
  verdict: 'verdict',
  country: 'country',
  activeFrom: 'activeFrom',
  activeTo: 'activeTo',
  funnelStep: 'funnelStep',
  aiVerdict: 'aiVerdict',
  acqTouch: 'acqTouch',
  acqSource: 'acqSource',
  acqMedium: 'acqMedium',
  acqCampaign: 'acqCampaign',
  acqUnattributed: 'acqUnattributed',
  acqConverted: 'acqConverted',
  acqWindow: 'acqWindow',
  adminRole: 'role',
  signupClient: 'signupClient',
} as const satisfies Partial<Record<keyof UsersListView, string>>;
export type UsersFilterKey = keyof typeof USERS_FILTER_PARAMS;
export const USERS_FILTER_KEYS = Object.keys(USERS_FILTER_PARAMS) as UsersFilterKey[];

export const USERS_PAGE_PARAM = 'page';
export const USERS_LIMIT_PARAM = 'limit';
export const USERS_SORT_PARAM = 'sort';
export const USERS_ORDER_PARAM = 'order';
export const USERS_ORG_PARAM = 'org';
export const USERS_TAGS_PARAM = 'tags';
export const USERS_USER_ID_PARAM = USER_ID_PARAM;
/** Read only, so links from before the Signed up filter still open the last-hour view. */
const LEGACY_RECENT_SIGNUPS_PARAM = 'recentSignups';

const USERS_VIEW_PARAMS = [
  USERS_PAGE_PARAM,
  USERS_LIMIT_PARAM,
  USERS_SORT_PARAM,
  USERS_ORDER_PARAM,
  USERS_ORG_PARAM,
  USERS_TAGS_PARAM,
  'groupBy',
  LEGACY_RECENT_SIGNUPS_PARAM,
  ...Object.values(USERS_FILTER_PARAMS),
] as const;

/**
 * `userId` is separate: it is only read, so that the old `/admin?userId=` links can redirect to
 * `/admin/users/$userId` (adminRoute's beforeLoad).
 */
export const USERS_TAB_PARAMS = [...USERS_VIEW_PARAMS, USERS_USER_ID_PARAM] as const;

export type UsersSearch = {
  [USERS_PAGE_PARAM]?: number;
  [USERS_LIMIT_PARAM]?: number;
  [USERS_SORT_PARAM]?: AdminUsersSortField;
  [USERS_ORDER_PARAM]?: (typeof SORT_ORDERS)[number];
  [USERS_ORG_PARAM]?: string[];
  [USERS_TAGS_PARAM]?: string[];
  [USERS_USER_ID_PARAM]?: string;
  groupBy?: 'emailDomain';
  [LEGACY_RECENT_SIGNUPS_PARAM]?: 'hour';
  status?: UsersListView['status'];
  // Another route declares `plan` as a plain string and TanStack merges search types across routes;
  // the parser still only yields a known plan.
  plan?: string;
  domain?: string;
  method?: UsersListView['signupMethod'];
  verified?: UsersListView['verified'];
  keys?: UsersListView['hasApiKey'];
  internal?: UsersListView['isInternal'];
  synthetic?: UsersListView['isSynthetic'];
  lastActiveFrom?: string;
  lastActiveTo?: string;
  firstValueFrom?: string;
  firstValueTo?: string;
  signedUp?: UsersListView['signedUp'];
  risk?: UsersListView['risk'];
  createdFrom?: string;
  createdTo?: string;
  verdict?: UsersListView['verdict'];
  country?: UsersListView['country'];
  activeFrom?: string;
  activeTo?: string;
  funnelStep?: UsersListView['funnelStep'];
  aiVerdict?: UsersListView['aiVerdict'];
  acqTouch?: UsersListView['acqTouch'];
  acqSource?: UsersListView['acqSource'];
  acqMedium?: UsersListView['acqMedium'];
  acqCampaign?: UsersListView['acqCampaign'];
  acqUnattributed?: UsersListView['acqUnattributed'];
  acqConverted?: UsersListView['acqConverted'];
  acqWindow?: UsersListView['acqWindow'];
  role?: string;
  signupClient?: string;
};

const parseLimit = (value: unknown): number | undefined => {
  const limit = toNumber(value);
  return PAGE_LIMIT_OPTIONS.includes(limit) ? limit : undefined;
};

// Only a full ISO instant, normalized, so a link cannot smuggle a free-form date string to the API.
export const parseInstant = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};

// Mirrors AdminUsersFilterSchema's active window days.
export const parseUtcDay = (value: unknown): string | undefined =>
  typeof value === 'string' && isUtcDay(value) ? value : undefined;

// Mirrors AdminUsersFilterSchema.emailDomain, so a link can never carry a domain the API rejects.
export const parseDomain = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const domain = value.trim().toLowerCase();
  return /^[a-z0-9.-]{1,253}$/.test(domain) ? domain : undefined;
};

export const parseCountry = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  if (value === COUNTRY_FILTER_UNKNOWN) return value;
  const code = value.trim().toUpperCase();
  return isCountryCode(code) ? code : undefined;
};

// The id is interpolated into `/api/users/<id>`, so only an ObjectId may come in from a link.
export const parseUserId = parseObjectId;

// A view param that fails to parse still asked for a view. Keeping the default page stops
// `validateSearch` from reducing `?sort=bogus` to a bare visit that restores the saved view.
// Other tabs get no fallback: Users owns bare names like `status`, which another tab's link may carry.
// No `tab` is the Users tab, the console's default.
const parseUsersPage = (value: unknown, search: Record<string, unknown> = {}): number | undefined =>
  parsePage(value) ??
  ((search[ADMIN_TAB_PARAM] ?? ADMIN_USERS_TAB_SLUG) === ADMIN_USERS_TAB_SLUG &&
  USERS_VIEW_PARAMS.some(key => search[key] !== undefined)
    ? DEFAULT_USERS_PARAMS.page
    : undefined);

/**
 * Per-key coercion for the route's `validateSearch`, given the whole raw search as well; anything
 * invalid becomes undefined.
 */
const parsePlanFilter = oneOf(USER_PLAN_FILTERS);
const parsePlan = (value: unknown) => parsePlanFilter(fromLegacyPlanFilter(value));
const parseFlag = oneOf(['true'] as const);
// A campaign part as the Analytics row carries it; the server folds case and spacing.
const parseAcquisitionPart = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const part = value.trim();
  return part.length > 0 && part.length <= ACQUISITION_FOLDED_FIELD_LIMIT ? part : undefined;
};

const parseSignupClient = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return SIGNUP_CLIENT_ID_PATTERN.test(id) ? id : undefined;
};

export const USERS_SEARCH_PARSERS: {
  readonly [K in keyof UsersSearch]-?: (value: unknown, search?: Record<string, unknown>) => UsersSearch[K];
} = {
  [USERS_PAGE_PARAM]: parseUsersPage,
  [USERS_LIMIT_PARAM]: parseLimit,
  [USERS_SORT_PARAM]: oneOf(ADMIN_USERS_SORT_FIELDS),
  [USERS_ORDER_PARAM]: oneOf(SORT_ORDERS),
  [USERS_ORG_PARAM]: parseStringList,
  [USERS_TAGS_PARAM]: parseStringList,
  [USERS_USER_ID_PARAM]: parseUserId,
  groupBy: oneOf(['emailDomain'] as const),
  [LEGACY_RECENT_SIGNUPS_PARAM]: oneOf(['hour'] as const),
  status: oneOf(USER_STATUS_FILTERS),
  plan: parsePlan,
  domain: parseDomain,
  method: oneOf(USER_SIGNUP_METHOD_FILTERS),
  verified: oneOf(YES_NO_FILTERS),
  keys: oneOf(YES_NO_FILTERS),
  internal: oneOf(YES_NO_FILTERS),
  synthetic: oneOf(YES_NO_FILTERS),
  lastActiveFrom: parseInstant,
  lastActiveTo: parseInstant,
  firstValueFrom: parseInstant,
  firstValueTo: parseInstant,
  signedUp: oneOf(USER_SIGNED_UP_FILTERS),
  risk: oneOf(USER_RISK_FILTERS),
  createdFrom: parseInstant,
  createdTo: parseInstant,
  verdict: oneOf(USER_VERDICT_FILTERS),
  country: parseCountry,
  activeFrom: parseUtcDay,
  activeTo: parseUtcDay,
  funnelStep: oneOf(USER_FUNNEL_STEP_FILTERS),
  aiVerdict: oneOf(USER_AI_VERDICT_FILTERS),
  acqTouch: oneOf(USER_ACQUISITION_TOUCH_FILTERS),
  acqSource: parseAcquisitionPart,
  acqMedium: parseAcquisitionPart,
  acqCampaign: parseAcquisitionPart,
  acqUnattributed: parseFlag,
  acqConverted: parseFlag,
  acqWindow: oneOf(USER_ACQUISITION_WINDOW_FILTERS),
  role: parseObjectId,
  signupClient: parseSignupClient,
};

function filtersFromSearch(search: Record<string, unknown>): Pick<UsersListView, UsersFilterKey> {
  return {
    status: USERS_SEARCH_PARSERS.status(search.status),
    plan: parsePlan(search.plan),
    emailDomain: USERS_SEARCH_PARSERS.domain(search.domain),
    signupMethod: USERS_SEARCH_PARSERS.method(search.method),
    verified: USERS_SEARCH_PARSERS.verified(search.verified),
    hasApiKey: USERS_SEARCH_PARSERS.keys(search.keys),
    isInternal: USERS_SEARCH_PARSERS.internal(search.internal),
    isSynthetic: USERS_SEARCH_PARSERS.synthetic(search.synthetic),
    lastActiveFrom: parseInstant(search.lastActiveFrom),
    lastActiveTo: parseInstant(search.lastActiveTo),
    firstValueFrom: parseInstant(search.firstValueFrom),
    firstValueTo: parseInstant(search.firstValueTo),
    signedUp:
      USERS_SEARCH_PARSERS.signedUp(search.signedUp) ??
      USERS_SEARCH_PARSERS[LEGACY_RECENT_SIGNUPS_PARAM](search[LEGACY_RECENT_SIGNUPS_PARAM]),
    risk: USERS_SEARCH_PARSERS.risk(search.risk),
    createdFrom: parseInstant(search.createdFrom),
    createdTo: parseInstant(search.createdTo),
    verdict: USERS_SEARCH_PARSERS.verdict(search.verdict),
    country: parseCountry(search.country),
    activeFrom: parseUtcDay(search.activeFrom),
    activeTo: parseUtcDay(search.activeTo),
    funnelStep: USERS_SEARCH_PARSERS.funnelStep(search.funnelStep),
    aiVerdict: USERS_SEARCH_PARSERS.aiVerdict(search.aiVerdict),
    acqTouch: USERS_SEARCH_PARSERS.acqTouch(search.acqTouch),
    acqSource: USERS_SEARCH_PARSERS.acqSource(search.acqSource),
    acqMedium: USERS_SEARCH_PARSERS.acqMedium(search.acqMedium),
    acqCampaign: USERS_SEARCH_PARSERS.acqCampaign(search.acqCampaign),
    acqUnattributed: USERS_SEARCH_PARSERS.acqUnattributed(search.acqUnattributed),
    acqConverted: USERS_SEARCH_PARSERS.acqConverted(search.acqConverted),
    acqWindow: USERS_SEARCH_PARSERS.acqWindow(search.acqWindow),
    adminRole: parseObjectId(search.role),
    signupClient: parseSignupClient(search.signupClient),
  };
}

/**
 * The list view a URL describes, or undefined when it carries none of the view params (a bare
 * `?tab=users`, which restores the last view from localStorage). When any view param is present the
 * URL describes the whole view and a missing one means its default, so a shared link never picks up
 * the recipient's saved filters.
 */
export function usersViewFromSearch(search: Record<string, unknown>): UsersListView | undefined {
  const parsed = {
    page: parsePage(search[USERS_PAGE_PARAM]),
    limit: parseLimit(search[USERS_LIMIT_PARAM]),
    sortField: USERS_SEARCH_PARSERS[USERS_SORT_PARAM](search[USERS_SORT_PARAM]),
    sortOrder: USERS_SEARCH_PARSERS[USERS_ORDER_PARAM](search[USERS_ORDER_PARAM]),
    orgSearch: parseStringList(search[USERS_ORG_PARAM]),
    tags: parseStringList(search[USERS_TAGS_PARAM]),
    groupBy: USERS_SEARCH_PARSERS.groupBy(search.groupBy),
    ...filtersFromSearch(search),
  };
  if (Object.values(parsed).every(value => value === undefined)) return undefined;
  // Unset filters stay as explicit undefined keys, so spreading a view over stored params clears them.
  return {
    ...parsed,
    page: parsed.page ?? DEFAULT_USERS_PARAMS.page,
    limit: parsed.limit ?? DEFAULT_USERS_PARAMS.limit,
    sortField: parsed.sortField ?? DEFAULT_USERS_PARAMS.sortField,
    sortOrder: parsed.sortOrder ?? DEFAULT_USERS_PARAMS.sortOrder,
    orgSearch: parsed.orgSearch ?? DEFAULT_USERS_PARAMS.orgSearch,
    tags: parsed.tags ?? DEFAULT_USERS_PARAMS.tags,
  };
}

const sameList = (a: readonly string[] = [], b: readonly string[] = []) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/**
 * The view params to write for `params`. Defaults are left out to keep links short, except `page`,
 * which is always written so every Users URL carries a view param and reads back as a whole view
 * (see usersViewFromSearch) rather than as "restore from localStorage".
 */
export function usersViewToSearch(params: UsersListView): Omit<UsersSearch, typeof USERS_USER_ID_PARAM> {
  const unlessDefault = <T>(value: T, isDefault: boolean): T | undefined => (isDefault ? undefined : value);
  return {
    [USERS_PAGE_PARAM]: parsePage(params.page) ?? DEFAULT_USERS_PARAMS.page,
    [USERS_LIMIT_PARAM]: unlessDefault(parseLimit(params.limit), params.limit === DEFAULT_USERS_PARAMS.limit),
    [USERS_SORT_PARAM]: unlessDefault(
      USERS_SEARCH_PARSERS[USERS_SORT_PARAM](params.sortField),
      params.sortField === DEFAULT_USERS_PARAMS.sortField
    ),
    [USERS_ORDER_PARAM]: unlessDefault(
      USERS_SEARCH_PARSERS[USERS_ORDER_PARAM](params.sortOrder),
      params.sortOrder === DEFAULT_USERS_PARAMS.sortOrder
    ),
    [USERS_ORG_PARAM]: unlessDefault(
      parseStringList(params.orgSearch),
      sameList(params.orgSearch, DEFAULT_USERS_PARAMS.orgSearch)
    ),
    [USERS_TAGS_PARAM]: parseStringList(params.tags),
    groupBy: params.groupBy,
    [LEGACY_RECENT_SIGNUPS_PARAM]: undefined,
    status: params.status,
    plan: params.plan,
    domain: params.emailDomain,
    method: params.signupMethod,
    verified: params.verified,
    keys: params.hasApiKey,
    internal: params.isInternal,
    synthetic: params.isSynthetic,
    lastActiveFrom: parseInstant(params.lastActiveFrom),
    lastActiveTo: parseInstant(params.lastActiveTo),
    firstValueFrom: parseInstant(params.firstValueFrom),
    firstValueTo: parseInstant(params.firstValueTo),
    signedUp: params.signedUp,
    risk: params.risk,
    createdFrom: parseInstant(params.createdFrom),
    createdTo: parseInstant(params.createdTo),
    verdict: params.verdict,
    country: params.country,
    activeFrom: parseUtcDay(params.activeFrom),
    activeTo: parseUtcDay(params.activeTo),
    funnelStep: params.funnelStep,
    aiVerdict: params.aiVerdict,
    acqTouch: params.acqTouch,
    acqSource: params.acqSource,
    acqMedium: params.acqMedium,
    acqCampaign: params.acqCampaign,
    acqUnattributed: params.acqUnattributed,
    acqConverted: params.acqConverted,
    acqWindow: params.acqWindow,
    role: parseObjectId(params.adminRole),
    signupClient: parseSignupClient(params.signupClient),
  };
}

/** The `/admin` search for the Users tab showing `filters` over the default view, for links from other tabs. */
export function usersTabLinkSearch(filters: Partial<Pick<UsersListView, UsersFilterKey>>): Record<string, unknown> {
  return { [ADMIN_TAB_PARAM]: ADMIN_USERS_TAB_SLUG, ...usersViewToSearch({ ...DEFAULT_USERS_PARAMS, ...filters }) };
}

/** Whether two param sets describe the same list view (the free-text search is not compared). */
export function isSameUsersView(a: UsersListView, b: UsersListView): boolean {
  return (
    a.page === b.page &&
    a.limit === b.limit &&
    a.sortField === b.sortField &&
    a.sortOrder === b.sortOrder &&
    sameList(a.orgSearch, b.orgSearch) &&
    sameList(a.tags, b.tags) &&
    a.groupBy === b.groupBy &&
    USERS_FILTER_KEYS.every(key => a[key] === b[key])
  );
}

/** Every filter cleared: what "Clear filters" and the All view apply. Keeps sort, page size and grouping. */
export const CLEARED_FILTER_PARAMS: Partial<UsersListParams> = {
  page: 1,
  orgSearch: DEFAULT_USERS_PARAMS.orgSearch,
  tags: [],
  ...Object.fromEntries(USERS_FILTER_KEYS.map(key => [key, undefined])),
};

/** A window's end, counted only when its start is unset: a window is one filter however many ends are set. */
const WINDOW_ENDS: Partial<Record<UsersFilterKey, UsersFilterKey>> = {
  createdTo: 'createdFrom',
  activeTo: 'activeFrom',
  lastActiveTo: 'lastActiveFrom',
  firstValueTo: 'firstValueFrom',
};

export const countActiveFilters = (params: UsersListView): number =>
  USERS_FILTER_KEYS.filter(key => {
    const start = WINDOW_ENDS[key];
    return params[key] !== undefined && !(start && params[start] !== undefined);
  }).length +
  (params.orgSearch.length > 0 && !params.orgSearch.includes('all') ? 1 : 0) +
  (params.tags.length > 0 ? 1 : 0);

/** A stored copy from before the list rebuild may carry an old page size or the hour-only flag. */
export function migrateStoredUsersParams(stored: Record<string, unknown>): UsersListParams {
  const view = usersViewFromSearch({
    page: stored.page,
    limit: stored.limit,
    sort: stored.sortField,
    order: stored.sortOrder,
    org: stored.orgSearch,
    tags: stored.tags,
    groupBy: stored.groupBy,
    recentSignups: stored.recentSignups,
    ...Object.fromEntries(USERS_FILTER_KEYS.map(key => [USERS_FILTER_PARAMS[key], stored[key]])),
  });
  return {
    ...DEFAULT_USERS_PARAMS,
    ...view,
    search: typeof stored.search === 'string' ? stored.search.slice(0, 500) : '',
  };
}
