import {
  AI_USAGE_TRANSACTION_TYPES,
  CreditHolderType,
  GatewayTimeoutError,
  UnprocessableEntityError,
} from '@bike4mind/common';
import {
  AnalyticsUserDay,
  CreditTransaction,
  Organization,
  User,
  UserApiKey,
  mongoose,
  platformEndUserRepository,
  type IUserObject,
} from '@bike4mind/database';
import { ADMIN_USER_PROJECTION, type AdminUserListItem } from '../../app/utils/adminUserProjection';
import {
  assertCanFilterByPlan,
  type AdminUsersFilter,
  type AdminUsersListParams,
  type AdminUsersListResponse,
  type AdminUsersSummary,
} from '../../app/utils/adminUsersFilter';
import { withSafeOrganization } from '../../utils/toSafeOrganizationSubdocument';
import { getDomainGroups, SIGNUP_SCAN_LIMIT } from '../../users/signupAnomaly';
import { COHORT_MAX_TIME_MS, funnelStepUserIds, withinBudget } from '../../analytics/activationFunnel';
import { ACQUISITION_BUDGET_MS, acquisitionCohortUserIds } from '../../analytics/acquisitionConversion';
import { ACQUISITION_UNATTRIBUTED_KEY, acquisitionKeyOf } from '../../app/utils/acquisitionTouch';
import { signupVerdictUserIds } from '../../analytics/realSignup';
import { loginCountryUserIds } from '../../analytics/countryRollup';
import { listAiAbuseAdvisories } from '../aiAdvisory/aiAbuseAdvisories';
import { adminUserPlans, planUserIds } from './adminUserPlans';
import {
  LIVE_API_KEY_STATUS,
  PROVIDER_END_USER_ID,
  adminUsersSort,
  buildAdminUsersMatch,
  organizationNamesOf,
} from './adminUsersQuery';

// ms. A list read that runs past this is a filter the indexes cannot serve; fail it rather than queue.
// Shared with the Analytics funnel so its counts and this drill-down fail on the same terms.
const LIST_MAX_TIME_MS = COHORT_MAX_TIME_MS;
const SPEND_WINDOW_MS = 30 * 86_400_000;
// The active ids feed an `_id: { $in }` match, so the list has to stay small enough for one query document.
export const ACTIVE_USERS_MAX = 50_000;

const toObjectId = (id: string) => new mongoose.Types.ObjectId(id);

/** The created window `verdict` and `funnelStep` classify; the filter schema requires both ends with them. */
function cohortWindow(filter: AdminUsersFilter, key: 'verdict' | 'funnelStep' | 'acqSource' | 'acqUnattributed') {
  if (!filter.createdFrom || !filter.createdTo) throw new Error(`${key} needs createdFrom and createdTo`);
  return { start: new Date(filter.createdFrom), end: new Date(filter.createdTo) };
}

/**
 * Users with a rolled-up day of first-party AI activity (the active flag) in [fromDay, toDay],
 * served by the { day, active, userId } index.
 */
async function activeUserIds(fromDay: string, toDay: string, maxTimeMS = LIST_MAX_TIME_MS): Promise<string[]> {
  const rows = await AnalyticsUserDay.aggregate<{ _id: string }>([
    { $match: { day: { $gte: fromDay, $lte: toDay }, active: true } },
    { $group: { _id: '$userId' } },
    { $limit: ACTIVE_USERS_MAX + 1 },
  ]).option({ maxTimeMS });
  if (rows.length > ACTIVE_USERS_MAX) {
    throw new UnprocessableEntityError(
      `More than ${ACTIVE_USERS_MAX.toLocaleString('en-US')} active users in this window. Narrow the active range.`
    );
  }
  return rows.map(row => row._id);
}

function splitByCountry(logins: Map<string, string>, country: string) {
  const matching: string[] = [];
  const other: string[] = [];
  for (const [id, loginCountry] of logins) (loginCountry === country ? matching : other).push(id);
  return { matching, other };
}

/**
 * The filter as a single leading `$match`, with organization names, live-key holders and the analytics
 * cohorts (verdict, active window, funnel step) resolved to ids. The list, export, domain groups and the
 * bulk resolver all start here, so one filter always selects the same users.
 */
export async function adminUsersPipeline(
  filter: AdminUsersFilter,
  now = new Date(),
  options: { expiresAt?: number } = {}
): Promise<mongoose.PipelineStage[]> {
  const queryOptions = () =>
    options.expiresAt === undefined ? {} : { maxTimeMS: remainingExportTime(options.expiresAt, LIST_MAX_TIME_MS) };
  const names = organizationNamesOf(filter);
  const organizationIds =
    names && names.length > 0
      ? (
          await Organization.find({ name: { $in: names } })
            .setOptions(queryOptions())
            .select('_id')
            .lean()
        ).map(org => org._id)
      : [];
  // Key rows store userId as a string. One id per keyed user, which stays far below the 16 MB result cap.
  const liveApiKeyUserIds = filter.hasApiKey
    ? (
        (await UserApiKey.distinct('userId', { status: LIVE_API_KEY_STATUS }).setOptions(queryOptions())) as unknown[]
      ).map(String)
    : undefined;
  const cohortMaxTimeMS =
    options.expiresAt === undefined ? LIST_MAX_TIME_MS : remainingExportTime(options.expiresAt, LIST_MAX_TIME_MS);
  const cohortOptions = { now, deadlineMs: cohortMaxTimeMS };
  const acquisitionCohort = filter.acqUnattributed
    ? ACQUISITION_UNATTRIBUTED_KEY
    : filter.acqSource
      ? acquisitionKeyOf({ source: filter.acqSource, medium: filter.acqMedium, campaign: filter.acqCampaign })
      : undefined;
  const [verdictUserIds, activeIds, funnelIds, aiAbuseUserIds, acquisitionIds, platformEndUser, plans, loginCountries] =
    await Promise.all([
      filter.verdict
        ? signupVerdictUserIds({ ...cohortWindow(filter, 'verdict'), verdict: filter.verdict }, cohortOptions)
        : undefined,
      filter.activeFrom && filter.activeTo
        ? activeUserIds(filter.activeFrom, filter.activeTo, cohortMaxTimeMS)
        : undefined,
      filter.funnelStep
        ? funnelStepUserIds({ ...cohortWindow(filter, 'funnelStep'), step: filter.funnelStep }, cohortOptions)
        : undefined,
      filter.aiVerdict
        ? listAiAbuseAdvisories(now, { includeLinkedAccounts: false }).then(({ advisories }) =>
            advisories.map(advisory => advisory.userId)
          )
        : undefined,
      acquisitionCohort
        ? acquisitionCohortUserIds(
            cohortWindow(filter, filter.acqUnattributed ? 'acqUnattributed' : 'acqSource'),
            {
              touch: filter.acqTouch ?? 'first',
              key: acquisitionCohort,
              converted: filter.acqConverted === 'true',
              windowDays: Number(filter.acqWindow ?? '30'),
            },
            { now, expiresAt: Math.min(Date.now() + ACQUISITION_BUDGET_MS, options.expiresAt ?? Infinity) }
          )
        : undefined,
      filter.search && PROVIDER_END_USER_ID.test(filter.search)
        ? platformEndUserRepository.findByProviderEndUserId(filter.search.toLowerCase())
        : null,
      filter.plan ? planUserIds(now, cohortMaxTimeMS) : undefined,
      filter.country ? loginCountryUserIds(now, cohortMaxTimeMS) : undefined,
    ]);
  const match = buildAdminUsersMatch(filter, {
    now,
    organizationIds,
    toObjectId,
    liveApiKeyUserIds,
    verdictUserIds,
    activeUserIds: activeIds,
    funnelStepUserIds: funnelIds,
    aiAbuseUserIds,
    acquisitionUserIds: acquisitionIds,
    platformEndUserOwnerIds: platformEndUser ? [platformEndUser.keyOwnerId] : undefined,
    planUserIds: plans,
    countryLoginUserIds: filter.country && loginCountries ? splitByCountry(loginCountries, filter.country) : undefined,
  });
  // adminUsersQuery builds plain objects so it stays mongoose-free and unit-testable.
  return [{ $match: match }] as unknown as mongoose.PipelineStage[];
}

async function liveApiKeyCounts(userIds: string[]): Promise<Map<string, number>> {
  const rows: { _id: string; count: number }[] = await UserApiKey.aggregate([
    { $match: { userId: { $in: userIds }, status: LIVE_API_KEY_STATUS } },
    { $group: { _id: '$userId', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map(row => [row._id, row.count]));
}

/** AI usage over the last 30 days, bounded to one page of users so it never scans the whole ledger. */
async function spendLast30Days(userIds: string[], now: Date): Promise<Map<string, number>> {
  const rows: { _id: string; credits: number }[] = await CreditTransaction.aggregate([
    {
      $match: {
        ownerId: { $in: userIds },
        ownerType: CreditHolderType.User,
        createdAt: { $gte: new Date(now.getTime() - SPEND_WINDOW_MS) },
        type: { $in: AI_USAGE_TRANSACTION_TYPES },
      },
    },
    { $group: { _id: '$ownerId', credits: { $sum: { $abs: '$credits' } } } },
  ]);
  return new Map(rows.map(row => [row._id, row.credits]));
}

/** `canReadPlans` from canReadUserPlans: without it the Plan column is null and the Plan filter answers 403. */
export type AdminUsersViewer = { userId: string; isAdmin: boolean; canReadPlans: boolean };

export async function listAdminUsers(
  params: AdminUsersListParams,
  viewer: AdminUsersViewer,
  options: { logError: (message: string, error: unknown) => void },
  now = new Date()
): Promise<AdminUsersListResponse> {
  assertCanFilterByPlan(params, viewer.canReadPlans);
  const pipeline = [
    ...(await adminUsersPipeline(params, now)),
    { $sort: adminUsersSort(params.sortField, params.sortOrder) },
    // Only the provider names, for the Signed up column's method; never the provider ids.
    { $project: { ...ADMIN_USER_PROJECTION, 'authProviders.strategy': 1 } },
  ];
  const [result] = await User.aggregate(
    [
      ...pipeline,
      {
        $facet: {
          totalCount: [{ $count: 'count' }],
          paginatedResults: [{ $skip: (params.page - 1) * params.limit }, { $limit: params.limit }],
        },
      },
    ],
    { maxTimeMS: LIST_MAX_TIME_MS }
  );
  const totalUsers: number = result.totalCount[0]?.count ?? 0;
  const rows: IUserObject[] = result.paginatedResults;
  await User.populate(rows, { path: 'organizationId' });

  const ids = rows.map(row => String(row._id));
  const [keyCounts, spend, plans] = await Promise.all([
    ids.length > 0 ? liveApiKeyCounts(ids) : new Map<string, number>(),
    // Spend is a nice-to-have figure; a ledger failure must not take the list down with it.
    ids.length > 0
      ? spendLast30Days(ids, now).catch(error => {
          options.logError('Users list spend lookup failed', error);
          return null;
        })
      : new Map<string, number>(),
    viewer.canReadPlans
      ? adminUserPlans(ids, LIST_MAX_TIME_MS).catch(error => {
          options.logError('Users list plan lookup failed', error);
          return null;
        })
      : null,
  ]);

  return {
    users: rows.map(row => {
      const id = String(row._id);
      // withSafeOrganization keeps its input's type, but it has replaced the populated org with the safe shape.
      const { authProviders, ...listed } = row as IUserObject & { authProviders?: { strategy?: string }[] };
      const safe = withSafeOrganization(User.hydrate(listed).toJSON(), viewer);
      // The list is cross-tenant: a delegate is not scoped to their own org, so keep only identity.
      const user = (viewer.isAdmin ? safe : withOrganizationIdentityOnly(safe)) as unknown as AdminUserListItem;
      return {
        ...user,
        signupMethod: authProviders?.[0]?.strategy ?? 'email',
        apiKeyCount: keyCounts.get(id) ?? 0,
        spend30d: spend ? (spend.get(id) ?? 0) : null,
        plan: plans ? (plans.get(id) ?? 'free') : null,
      };
    }),
    totalUsers,
    page: params.page,
    totalPages: Math.ceil(totalUsers / params.limit),
  };
}

function withOrganizationIdentityOnly<T extends { organizationId?: unknown }>(row: T): T {
  const org = row.organizationId as { id?: unknown; name?: unknown } | null | undefined;
  if (typeof org !== 'object' || org === null || !('name' in org)) return row;
  return { ...row, organizationId: { id: org.id, name: org.name } };
}

/**
 * Hard ceiling on one CSV export; the response says when the filter matched more. Sized so the JSON
 * body (~260 bytes per row, ~430 worst case) stays under the 6 MB buffered Lambda response limit.
 */
export const USERS_EXPORT_MAX_ROWS = 15_000;
// ms. Reads more rows than a page, but must finish inside the 60 s server Lambda timeout.
const EXPORT_MAX_TIME_MS = 45_000;
// Leave response serialization and delivery headroom inside the 60-second Lambda limit.
const EXPORT_BUDGET_MS = 50_000;
const EXPORT_TIMEOUT_MESSAGE = 'The Users export took too long. Narrow the date range or filters.';

function remainingExportTime(expiresAt: number, limitMs = EXPORT_MAX_TIME_MS): number {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) throw new GatewayTimeoutError(EXPORT_TIMEOUT_MESSAGE);
  return Math.min(limitMs, remaining);
}

export type AdminUsersExportRow = Pick<
  IUserObject,
  | 'name'
  | 'username'
  | 'email'
  | 'createdAt'
  | 'isAdmin'
  | 'isBanned'
  | 'emailVerified'
  | 'lastActiveAt'
  | 'firstValueAt'
  | 'isInternal'
  | 'isSynthetic'
> & {
  id: string;
  organizationName: string | null;
  loginCount: number;
  lastLoginAt: Date | null;
};

/** The CSV columns for every user the filter matches, newest first, up to USERS_EXPORT_MAX_ROWS. */
export async function exportAdminUsers(
  filter: AdminUsersFilter,
  viewer: Pick<AdminUsersViewer, 'canReadPlans'>,
  now = new Date()
) {
  assertCanFilterByPlan(filter, viewer.canReadPlans);
  const expiresAt = Date.now() + EXPORT_BUDGET_MS;
  return withinBudget(readAdminUsersExport(filter, now, expiresAt), expiresAt, EXPORT_TIMEOUT_MESSAGE);
}

async function readAdminUsersExport(filter: AdminUsersFilter, now: Date, expiresAt: number) {
  const pipeline = await adminUsersPipeline(filter, now, { expiresAt });
  const maxTimeMS = remainingExportTime(expiresAt);
  const rows: (Omit<AdminUsersExportRow, 'id'> & { _id: unknown; organizationId?: unknown })[] = await User.aggregate([
    ...pipeline,
    { $sort: { createdAt: -1, _id: -1 } },
    { $limit: USERS_EXPORT_MAX_ROWS + 1 },
    {
      $project: {
        name: 1,
        username: 1,
        email: 1,
        createdAt: 1,
        isAdmin: 1,
        isBanned: 1,
        emailVerified: 1,
        lastActiveAt: 1,
        firstValueAt: 1,
        isInternal: 1,
        isSynthetic: 1,
        organizationId: 1,
        loginCount: { $size: { $ifNull: ['$loginRecords', []] } },
        lastLoginAt: { $max: '$loginRecords.loginTime' },
      },
    },
  ]).option({ maxTimeMS, allowDiskUse: true });
  const organizationIds = [...new Set(rows.flatMap(row => (row.organizationId ? [String(row.organizationId)] : [])))];
  const organizationMaxTimeMS = remainingExportTime(expiresAt, LIST_MAX_TIME_MS);
  const organizations =
    organizationIds.length > 0
      ? await Organization.find({ _id: { $in: organizationIds } })
          .maxTimeMS(organizationMaxTimeMS)
          .select('name')
          .lean()
      : [];
  const names = new Map(organizations.map(organization => [String(organization._id), organization.name]));
  return {
    truncated: rows.length > USERS_EXPORT_MAX_ROWS,
    users: rows.slice(0, USERS_EXPORT_MAX_ROWS).map(({ _id, organizationId, ...row }) => ({
      ...row,
      id: String(_id),
      organizationName: organizationId ? (names.get(String(organizationId)) ?? null) : null,
      lastLoginAt: row.lastLoginAt ?? null,
    })),
  };
}

/** Email-domain groups for the filtered users, newest SIGNUP_SCAN_LIMIT accounts at most. */
export async function adminUsersDomainGroups(
  filter: AdminUsersFilter,
  viewer: Pick<AdminUsersViewer, 'canReadPlans'>,
  now = new Date()
) {
  assertCanFilterByPlan(filter, viewer.canReadPlans);
  const users = await User.aggregate([
    ...(await adminUsersPipeline(filter, now)),
    { $sort: { createdAt: -1, _id: -1 } },
    { $limit: SIGNUP_SCAN_LIMIT + 1 },
    { $project: { email: 1, createdAt: 1 } },
  ]).option({ maxTimeMS: LIST_MAX_TIME_MS });
  const { groups, keysTruncated } = await getDomainGroups(users.slice(0, SIGNUP_SCAN_LIMIT));
  return { groups, keysTruncated, groupsTruncated: users.length > SIGNUP_SCAN_LIMIT };
}

/** Header and built-in view counts. Each is one count over an indexed or bounded field. */
export async function adminUsersSummary(now = new Date()): Promise<AdminUsersSummary> {
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const [total, activeThisWeek, newThisWeek, highRisk, suspended] = await Promise.all([
    User.estimatedDocumentCount(),
    User.countDocuments({ lastActiveAt: { $gte: weekAgo } }).maxTimeMS(LIST_MAX_TIME_MS),
    User.countDocuments({ createdAt: { $gte: weekAgo } }).maxTimeMS(LIST_MAX_TIME_MS),
    User.countDocuments({ 'signupGrantAssessment.band': 'review' }).maxTimeMS(LIST_MAX_TIME_MS),
    User.countDocuments({ isBanned: true }).maxTimeMS(LIST_MAX_TIME_MS),
  ]);
  return { total, activeThisWeek, views: { newThisWeek, highRisk, suspended } };
}
