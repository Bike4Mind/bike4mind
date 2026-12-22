import { ApiKeyStatus } from '@bike4mind/common';
import { signupClientIdMatch } from '@bike4mind/database';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import {
  COUNTRY_FILTER_UNKNOWN,
  RISK_BAND,
  SIGNED_UP_WINDOW_MS,
  type AdminUsersFilter,
  type AdminUsersSortField,
} from '../../app/utils/adminUsersFilter';

type Condition = Record<string, unknown>;

/** Organization filter values that are not organization names. */
export const ALL_ORGANIZATIONS = 'all';
export const UNASSIGNED_ORGANIZATION = 'Unassigned';

/** The organization names a filter names, or null when it does not narrow by organization. */
export function organizationNamesOf(filter: AdminUsersFilter): string[] | null {
  const names = filter.orgSearch ?? [];
  if (names.length === 0 || names.includes(ALL_ORGANIZATIONS)) return null;
  return names.filter(name => name !== UNASSIGNED_ORGANIZATION);
}

export const OBJECT_ID = /^[0-9a-f]{24}$/i;
// toProviderEndUserId output: what an LLM provider names in a safety notice about one of our users.
export const PROVIDER_END_USER_ID = /^[0-9a-f]{64}$/i;

function searchCondition(search: string, context: AdminUsersQueryContext): Condition {
  const { toObjectId } = context;
  const platformOwnerIds = (context.platformEndUserOwnerIds ?? []).filter(id => OBJECT_ID.test(id));
  const pattern = escapeRegex(search);
  return {
    $or: [
      { name: { $regex: pattern, $options: 'i' } },
      { username: { $regex: pattern, $options: 'i' } },
      { email: { $regex: pattern, $options: 'i' } },
      ...(OBJECT_ID.test(search) ? [{ _id: toObjectId(search) }] : []),
      ...(PROVIDER_END_USER_ID.test(search) ? [{ providerEndUserId: search.toLowerCase() }] : []),
      ...(platformOwnerIds.length > 0 ? [{ _id: { $in: platformOwnerIds.map(toObjectId) } }] : []),
    ],
  };
}

function tagsCondition(tags: string[]): Condition | null {
  // 'Admin' is the list's name for the isAdmin flag, not a stored tag (as in GET /api/users).
  const others = tags.filter(tag => tag !== 'Admin');
  const branches: Condition[] = [
    ...(tags.includes('Admin') ? [{ isAdmin: true }] : []),
    ...(others.length > 0 ? [{ tags: { $in: others } }] : []),
  ];
  if (branches.length === 0) return null;
  return branches.length === 1 ? branches[0] : { $or: branches };
}

const STATUS_CONDITIONS: Record<NonNullable<AdminUsersFilter['status']>, Condition> = {
  active: { isBanned: { $ne: true }, isModerated: { $ne: true } },
  suspended: { isBanned: true },
  restricted: { isModerated: true, isBanned: { $ne: true } },
};

export type AdminUsersQueryContext = {
  now: Date;
  /** Ids of the organizations `orgSearch` names, resolved by the caller. */
  organizationIds: unknown[];
  toObjectId: (id: string) => unknown;
  /** Users holding a live API key, resolved by the caller; required when the filter sets `hasApiKey`. */
  liveApiKeyUserIds?: string[];
  /** Users created in the window with the filter's signup verdict; required when it sets `verdict`. */
  verdictUserIds?: string[];
  /** Users with AI activity in the active window; required when the filter sets `activeFrom`/`activeTo`. */
  activeUserIds?: string[];
  /** Users created in the window whose furthest funnel step is the filter's; required with `funnelStep`. */
  funnelStepUserIds?: string[];
  /** Users the AI advisory flags as abuse; required when the filter sets `aiVerdict`. */
  aiAbuseUserIds?: string[];
  /** Users in the filter's Analytics acquisition row; required with `acqSource` or `acqUnattributed`. */
  acquisitionUserIds?: string[];
  /** The platform account behind a searched provider id that names a platform key's end user. */
  platformEndUserOwnerIds?: string[];
  /** Paid and Comped users (planUserIds in adminUserPlans.ts); required when the filter sets `plan`. */
  planUserIds?: { paid: string[]; comped: string[] };
  /** Users whose last sign-in country is / is not the filter's (loginCountryUserIds); required with `country`. */
  countryLoginUserIds?: { matching: string[]; other: string[] };
};

type ResolvedIdsKey =
  'verdictUserIds' | 'activeUserIds' | 'funnelStepUserIds' | 'aiAbuseUserIds' | 'acquisitionUserIds';

function planCondition(plan: NonNullable<AdminUsersFilter['plan']>, context: AdminUsersQueryContext): Condition {
  if (!context.planUserIds) throw new Error('plan needs planUserIds in the query context');
  const { paid, comped } = context.planUserIds;
  const toIds = (ids: string[]) => ids.filter(id => OBJECT_ID.test(id)).map(context.toObjectId);
  if (plan === 'free') return { _id: { $nin: toIds([...paid, ...comped]) } };
  return { _id: { $in: toIds(plan === 'paid' ? paid : comped) } };
}

/**
 * A user's country is their last sign-in country, else their signup country (userCountry in
 * countryRollup.ts); the signup branch must stay in step with normalizeCountry. Users with a sign-in
 * country are decided by the resolved ids alone.
 */
function countryCondition(country: string, context: AdminUsersQueryContext): Condition {
  if (!context.countryLoginUserIds) throw new Error('country needs countryLoginUserIds in the query context');
  const toIds = (ids: string[]) => ids.filter(id => OBJECT_ID.test(id)).map(context.toObjectId);
  const { matching, other } = context.countryLoginUserIds;
  if (country === COUNTRY_FILTER_UNKNOWN) {
    return {
      _id: { $nin: toIds(other) },
      $nor: [{ 'signupMeta.country': { $regex: '^\\s*(?!xx|zz)[a-z]{2}\\s*$', $options: 'i' } }],
    };
  }
  return {
    $or: [
      { _id: { $in: toIds(matching) } },
      { _id: { $nin: toIds(other) }, 'signupMeta.country': { $regex: `^\\s*${country}\\s*$`, $options: 'i' } },
    ],
  };
}

function resolvedIdsCondition(context: AdminUsersQueryContext, key: ResolvedIdsKey, filterKey: string): Condition {
  const ids = context[key];
  if (!ids) throw new Error(`${filterKey} needs ${key} in the query context`);
  return { _id: { $in: ids.filter(id => OBJECT_ID.test(id)).map(context.toObjectId) } };
}

/**
 * The `$match` for a filter. Every condition is on a User field, so it also serves `find()` callers.
 * `hasApiKey`, `plan`, `verdict`, the active window, `funnelStep` and the acquisition row match `_id` against ids
 * resolved up front rather than a per-user `$lookup`, which cost one subquery per filtered user.
 */
export function buildAdminUsersMatch(filter: AdminUsersFilter, context: AdminUsersQueryContext): Condition {
  const conditions: Condition[] = [];
  if (filter.search) conditions.push(searchCondition(filter.search, context));
  const tags = filter.tags && tagsCondition(filter.tags);
  if (tags) conditions.push(tags);

  const organizationNames = organizationNamesOf(filter);
  if (organizationNames) {
    conditions.push({
      $or: [
        { organizationId: { $in: context.organizationIds } },
        ...(filter.orgSearch?.includes(UNASSIGNED_ORGANIZATION) ? [{ organizationId: null }] : []),
      ],
    });
  }
  if (filter.status) conditions.push(STATUS_CONDITIONS[filter.status]);
  if (filter.plan) conditions.push(planCondition(filter.plan, context));
  if (filter.emailDomain) {
    // The domain or a subdomain of it: `@mail.example.com` matches example.com, `@notexample.com` does not.
    conditions.push({ email: { $regex: `@(?:[^@]+\\.)?${escapeRegex(filter.emailDomain)}$`, $options: 'i' } });
  }
  if (filter.signupMethod === 'email') {
    conditions.push({ $or: [{ authProviders: { $exists: false } }, { authProviders: { $size: 0 } }] });
  } else if (filter.signupMethod) {
    conditions.push({ 'authProviders.strategy': filter.signupMethod });
  }
  if (filter.verified) conditions.push({ emailVerified: filter.verified === 'yes' ? true : { $ne: true } });
  if (filter.signedUp) {
    conditions.push({ createdAt: { $gte: new Date(context.now.getTime() - SIGNED_UP_WINDOW_MS[filter.signedUp]) } });
  }
  if (filter.createdFrom || filter.createdTo) {
    conditions.push({
      createdAt: {
        ...(filter.createdFrom && { $gte: new Date(filter.createdFrom) }),
        ...(filter.createdTo && { $lt: new Date(filter.createdTo) }),
      },
    });
  }
  if (filter.isInternal) conditions.push({ isInternal: filter.isInternal === 'yes' ? true : { $ne: true } });
  if (filter.isSynthetic) conditions.push({ isSynthetic: filter.isSynthetic === 'yes' ? true : { $ne: true } });
  if (filter.lastActiveFrom && filter.lastActiveTo) {
    conditions.push({ lastActiveAt: { $gte: new Date(filter.lastActiveFrom), $lt: new Date(filter.lastActiveTo) } });
  }
  if (filter.firstValueFrom && filter.firstValueTo) {
    conditions.push({ firstValueAt: { $gte: new Date(filter.firstValueFrom), $lt: new Date(filter.firstValueTo) } });
  }
  if (filter.risk) conditions.push({ 'signupGrantAssessment.band': RISK_BAND[filter.risk] });
  if (filter.hasApiKey) {
    if (!context.liveApiKeyUserIds) throw new Error('hasApiKey needs liveApiKeyUserIds in the query context');
    const ids = context.liveApiKeyUserIds.filter(id => OBJECT_ID.test(id)).map(context.toObjectId);
    conditions.push({ _id: filter.hasApiKey === 'yes' ? { $in: ids } : { $nin: ids } });
  }
  if (filter.verdict) conditions.push(resolvedIdsCondition(context, 'verdictUserIds', 'verdict'));
  if (filter.activeFrom || filter.activeTo) {
    conditions.push(resolvedIdsCondition(context, 'activeUserIds', 'activeFrom'));
  }
  if (filter.funnelStep) conditions.push(resolvedIdsCondition(context, 'funnelStepUserIds', 'funnelStep'));
  if (filter.aiVerdict) conditions.push(resolvedIdsCondition(context, 'aiAbuseUserIds', 'aiVerdict'));
  if (filter.acqSource || filter.acqUnattributed) {
    conditions.push(
      resolvedIdsCondition(context, 'acquisitionUserIds', filter.acqSource ? 'acqSource' : 'acqUnattributed')
    );
  }
  if (filter.country) conditions.push(countryCondition(filter.country, context));
  if (filter.adminRole) conditions.push({ adminRoleIds: context.toObjectId(filter.adminRole) });
  if (filter.signupClient) conditions.push(signupClientIdMatch(filter.signupClient));
  return conditions.length > 0 ? { $and: conditions } : {};
}

/** Keys that still authenticate or could again: the set a revoke disables (see bulkAbuseResponse.ts). */
export const LIVE_API_KEY_STATUS = { $ne: ApiKeyStatus.DISABLED };

/** `_id` breaks ties so pages never repeat or skip rows that share a sort value. */
export function adminUsersSort(field: AdminUsersSortField, order: 'asc' | 'desc'): Record<string, 1 | -1> {
  const direction = order === 'asc' ? 1 : -1;
  return { [field]: direction, _id: direction };
}
