import {
  AnalyticsDaily,
  AnalyticsUserDay,
  ANALYTICS_BY_MODEL_LIMIT,
  analyticsDailyRepository,
  analyticsUserDayRepository,
  UsageEvent,
  type IAnalyticsDailyByCountry,
  type IAnalyticsDailyInternal,
  type IAnalyticsDailySignups,
  type IAnalyticsUserDay,
} from '@bike4mind/database';
import { ACTIVE_SOURCES, UNCLASSIFIED_SOURCE } from '@bike4mind/common';
import { aiAccessDeniedMessage } from '@bike4mind/services/userService/accountState';
import { countByCountry, resolveUserCountries, signupsByCountry } from './countryRollup';
import { loadPayers, payingCountries } from './payingRollup';
import { classifyRealSignups } from './realSignup';
import { classifySignupWindow, isCountedUser, loadCountingContext, loadUserFlags } from './signupCohort';

const DAY_MS = 24 * 60 * 60 * 1000;
const QUERY_DEADLINE_MS = 120_000;
const USER_BATCH = 1000;
export const MAU_WINDOW_DAYS = 28;
export const WAU_WINDOW_DAYS = 7;

export const SIGNUP_REEVALUATION_DAYS = 14;

type RollupLogger = { warn: (message: string) => void };
// maxTimeMS overrides the per-query deadline for callers inside a request budget (the overview's live slice).
type RollupOptions = { now?: Date; logger?: RollupLogger; maxTimeMS?: number };

export const formatDay = (date: Date): string => date.toISOString().slice(0, 10);

const dayBounds = (day: string) => {
  const start = new Date(`${day}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(start.getTime()) || formatDay(start) !== day) {
    throw new Error(`Invalid rollup day: ${day}`);
  }
  return { start, end: new Date(start.getTime() + DAY_MS) };
};

export const shiftDay = (day: string, days: number) =>
  formatDay(new Date(dayBounds(day).start.getTime() + days * DAY_MS));

const bump = (map: Map<string, number>, key: string, by: number) => map.set(key, (map.get(key) ?? 0) + by);

const toRecord = (map: Map<string, number>, limit?: number): Record<string, number> => {
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return Object.fromEntries(limit ? entries.slice(0, limit) : entries);
};

type CohortResult = { signups: IAnalyticsDailySignups; classifiedIds: string[]; suspectedIds: string[] };

/** Signup counts for the accounts created on `day`; read-only, so it also serves the live slice for today. */
export async function classifyCohort(
  day: string,
  { now = new Date(), logger = console, maxTimeMS = QUERY_DEADLINE_MS }: RollupOptions
): Promise<CohortResult> {
  const { start, end } = dayBounds(day);
  const ctx = await loadCountingContext();
  const [{ legitIds, suspectedIds }, { counted, signalsById, truncated }] = await Promise.all([
    classifyRealSignups(start, end, { deadlineMs: maxTimeMS, ctx }),
    classifySignupWindow(start, end, { now, deadlineMs: maxTimeMS, ctx }),
  ]);
  // The scan only feeds bySignal; truncation cannot change the real/suspected split.
  if (truncated) logger.warn(`analytics rollup: signup candidate scan truncated for ${day}`);

  const signups: IAnalyticsDailySignups = {
    legit: legitIds.length,
    suspected: suspectedIds.length,
    unclassified: 0,
    bySignal: {},
  };
  for (const candidate of counted) {
    for (const signal of signalsById.get(candidate.id) ?? []) {
      signups.bySignal[signal] = (signups.bySignal[signal] ?? 0) + 1;
    }
  }
  return { signups, classifiedIds: [...legitIds, ...suspectedIds], suspectedIds };
}

/**
 * Classifies the accounts created on `day` and writes the `suspected` flag back on that cohort's
 * user-day rows. Returns the signup counts, overall and by country, for the day's analytics_daily row.
 */
export async function evaluateSignupDay(
  day: string,
  options: RollupOptions = {}
): Promise<{ signups: IAnalyticsDailySignups; signupsByCountry: IAnalyticsDailyByCountry['signups'] }> {
  const { signups, classifiedIds, suspectedIds } = await classifyCohort(day, options);
  const suspected = new Set(suspectedIds);
  const countries = await resolveUserCountries(classifiedIds, dayBounds(day).end, {
    deadlineMs: options.maxTimeMS ?? QUERY_DEADLINE_MS,
  });
  // Write final verdicts directly; a partial run must not clear suspected users or unscanned accounts.
  for (const verdict of [false, true]) {
    const ids = classifiedIds.filter(id => suspected.has(id) === verdict);
    for (let i = 0; i < ids.length; i += USER_BATCH) {
      await AnalyticsUserDay.updateMany(
        { signupDay: day, userId: { $in: ids.slice(i, i + USER_BATCH) } },
        { $set: { suspected: verdict } }
      ).maxTimeMS(QUERY_DEADLINE_MS);
    }
  }
  const legitIds = classifiedIds.filter(id => !suspected.has(id));
  return { signups, signupsByCountry: signupsByCountry(legitIds, suspectedIds, countries) };
}

/**
 * Suspected verdict for each user. A user already holding user-day rows keeps their verdict (the
 * trailing re-evaluation refreshes recent cohorts); a user's first appearance classifies their signup cohort.
 */
async function resolveSuspected(entries: [string, string | undefined][], options: RollupOptions): Promise<Set<string>> {
  const ids = entries.map(([id]) => id);
  const known = new Set<string>();
  const suspected = new Set<string>();
  for (let i = 0; i < ids.length; i += USER_BATCH) {
    const slice = ids.slice(i, i + USER_BATCH);
    // One row per user (all of a user's rows share the verdict); reading every row would grow with history.
    const rows = await AnalyticsUserDay.aggregate<{ _id: string; suspected: boolean }>([
      { $match: { userId: { $in: slice } } },
      { $sort: { userId: 1, day: 1 } },
      { $group: { _id: '$userId', suspected: { $first: '$suspected' } } },
    ]).option({ maxTimeMS: QUERY_DEADLINE_MS });
    for (const row of rows) {
      known.add(row._id);
      if (row.suspected) suspected.add(row._id);
    }
  }
  const cohorts = new Map<string, Set<string>>();
  for (const [id, signupDay] of entries) {
    if (known.has(id) || !signupDay) continue;
    if (!cohorts.has(signupDay))
      cohorts.set(signupDay, new Set((await classifyCohort(signupDay, options)).suspectedIds));
    if (cohorts.get(signupDay)?.has(id)) suspected.add(id);
  }
  return suspected;
}

type InternalDayIds = { day: string; userIds: readonly string[] };
type InternalWindow = { week: Set<string>; month: Set<string>; complete: boolean };

/**
 * Internal ids active in the WAU and MAU windows ending on `day`, from the ids stored on the daily rows.
 * `current` stands in for its day's row, which the caller has not written yet (or, for today, never writes).
 * `complete` is false when a row in the window predates internal counts, so the window undercounts.
 */
export async function internalWindowIds(
  day: string,
  current: InternalDayIds,
  { maxTimeMS = QUERY_DEADLINE_MS }: RollupOptions = {}
): Promise<InternalWindow> {
  const monthStart = shiftDay(day, -(MAU_WINDOW_DAYS - 1));
  const weekStart = shiftDay(day, -(WAU_WINDOW_DAYS - 1));
  const rows = await AnalyticsDaily.find({ day: { $gte: monthStart, $lte: day } }, { day: 1, 'internal.userIds': 1 })
    .maxTimeMS(maxTimeMS)
    .lean<{ day: string; internal?: Pick<IAnalyticsDailyInternal, 'userIds'> }[]>();
  const complete = rows.every(row => row.day === current.day || row.internal);
  const idsByDay = new Map<string, readonly string[]>(rows.map(row => [row.day, row.internal?.userIds ?? []]));
  if (current.day >= monthStart && current.day <= day) idsByDay.set(current.day, current.userIds);
  const week = new Set<string>();
  const month = new Set<string>();
  for (const [rowDay, ids] of idsByDay) {
    for (const id of ids) {
      month.add(id);
      if (rowDay >= weekStart) week.add(id);
    }
  }
  return { week, month, complete };
}

export const unionSize = (...sets: Iterable<string>[]) => new Set(sets.flatMap(ids => [...ids])).size;

/**
 * WAU/MAU ending on `day` for both sides, and their exact union. A user whose flags changed inside the
 * window sits on both sides (each day is classified when it is rolled up), so "all" is the union, not the sum.
 */
async function windowCounts(day: string, current: InternalDayIds) {
  const week = [shiftDay(day, -(WAU_WINDOW_DAYS - 1)), day] as const;
  const month = [shiftDay(day, -(MAU_WINDOW_DAYS - 1)), day] as const;
  const [weekIds, monthIds, apiWau, apiMau, internal] = await Promise.all([
    analyticsUserDayRepository.distinctUserIds(...week, { active: true }),
    analyticsUserDayRepository.distinctUserIds(...month, { active: true }),
    analyticsUserDayRepository.distinctUserIds(...week, { sources: 'api' }),
    analyticsUserDayRepository.distinctUserIds(...month, { sources: 'api' }),
    internalWindowIds(day, current),
  ]);
  return {
    monthIds,
    wau: weekIds.length,
    mau: monthIds.length,
    api: { wau: apiWau.length, mau: apiMau.length },
    internal: {
      wau: internal.week.size,
      mau: internal.month.size,
      allWau: unionSize(weekIds, internal.week),
      allMau: unionSize(monthIds, internal.month),
      windowComplete: internal.complete,
    },
  };
}

/** MAU ending on `day` by country, each user placed by where they were as of the end of that day. */
async function mauByCountry(day: string, monthIds: readonly string[]) {
  const countries = await resolveUserCountries(monthIds, dayBounds(day).end, { deadlineMs: QUERY_DEADLINE_MS });
  return countByCountry(monthIds, countries);
}

/**
 * Subscriptions only hold their current state, so paying customers are recorded when the day that just
 * ended is rolled up (as the revenue snapshot is), never when an older day is re-rolled or backfilled.
 */
export const isPayingSnapshotDay = (day: string, now: Date) => {
  const lag = now.getTime() - dayBounds(day).end.getTime();
  return lag >= 0 && lag < DAY_MS;
};

async function payingByCountryNow(now: Date) {
  const payers = await loadPayers(QUERY_DEADLINE_MS);
  const ids = [...new Set(payers.filter((payer): payer is string => payer !== null))];
  const [ctx, users] = await Promise.all([loadCountingContext(), loadUserFlags(ids, QUERY_DEADLINE_MS)]);
  return payingCountries(payers, now, { users, ctx, deadlineMs: QUERY_DEADLINE_MS });
}

/** Recomputes WAU/MAU for rolled-up days after `day`, whose windows include it. */
async function refreshLaterWindows(day: string, current: InternalDayIds) {
  const later = await AnalyticsDaily.find(
    { day: { $gt: day, $lte: shiftDay(day, MAU_WINDOW_DAYS - 1) } },
    { day: 1, 'internal.dau': 1 }
  )
    .maxTimeMS(QUERY_DEADLINE_MS)
    .lean<{ day: string; internal?: Pick<IAnalyticsDailyInternal, 'dau'> }[]>();
  for (const { day: laterDay, internal: laterInternal } of later) {
    const { monthIds, wau, mau, api, internal } = await windowCounts(laterDay, current);
    const update: Record<string, number | boolean | Record<string, number>> = {
      wau,
      mau,
      'api.wau': api.wau,
      'api.mau': api.mau,
      // Derived from user-day rows alone, so unlike `internal` it is exact even on rows that predate it.
      'byCountry.mau': await mauByCountry(laterDay, monthIds),
    };
    // Rows from before internal counts were recorded stay without them until they are rolled up again.
    if (laterInternal) {
      for (const [key, value] of Object.entries(internal)) update[`internal.${key}`] = value;
    }
    await AnalyticsDaily.updateOne({ day: laterDay }, { $set: update }).maxTimeMS(QUERY_DEADLINE_MS);
  }
}

type EventGroup = {
  _id: {
    userId: string;
    ownerType: IAnalyticsUserDay['ownerType'];
    ownerId: string;
    feature: string;
    source?: string;
    model: string;
  };
  requests: number;
  credits: number;
};

type DayUsageAcc = {
  requests: number;
  credits: number;
  /** A first-party request that day: the user counts toward DAU/WAU/MAU. */
  active: boolean;
  features: Set<string>;
  sources: Set<string>;
  byOwner: Map<
    string,
    { ownerType: IAnalyticsUserDay['ownerType']; ownerId: string; requests: number; credits: number; active: boolean }
  >;
};

/**
 * Eligible users' usage on one UTC day, grouped the way rollupDay stores it, plus the ids and surfaces of
 * the internal users it leaves out. Read-only, so the admin overview reuses it for the live slice of today
 * and its numbers match the rollup. A user is active on a first-party request (ACTIVE_SOURCES, or a legacy
 * event with no source); `api` users are kept in `perUser` for the separate API series; `system` traffic
 * is dropped.
 */
export async function collectDayUsage(day: string, { maxTimeMS = QUERY_DEADLINE_MS }: RollupOptions = {}) {
  const { start, end } = dayBounds(day);
  const ctx = await loadCountingContext();

  const groups = await UsageEvent.aggregate<EventGroup>([
    { $match: { status: 'ok', createdAt: { $gte: start, $lt: end } } },
    {
      $group: {
        _id: {
          userId: '$userId',
          ownerType: '$ownerType',
          ownerId: '$ownerId',
          feature: '$feature',
          source: '$source',
          model: '$model',
        },
        requests: { $sum: 1 },
        credits: { $sum: '$creditsCharged' },
      },
    },
  ])
    .allowDiskUse(true)
    .option({ maxTimeMS });

  const users = await loadUserFlags([...new Set(groups.map(g => g._id.userId))], maxTimeMS);

  const perUser = new Map<string, DayUsageAcc>();
  const byFeature = new Map<string, number>();
  const bySource = new Map<string, number>();
  const byModel = new Map<string, number>();
  const internalIds = new Set<string>();
  const internalBySource = new Map<string, number>();
  let creditsConsumed = 0;

  for (const group of groups) {
    const { userId, ownerType, ownerId, feature, source, model } = group._id;
    if (source === 'system') continue;
    const active = !source || (ACTIVE_SOURCES as readonly string[]).includes(source);
    const user = users.get(userId);
    if (user && aiAccessDeniedMessage(user) !== null) continue;
    if (!isCountedUser(user, ctx)) {
      if (active) internalIds.add(userId);
      bump(internalBySource, source ?? UNCLASSIFIED_SOURCE, group.requests);
      continue;
    }
    const acc: DayUsageAcc = perUser.get(userId) ?? {
      active: false,
      requests: 0,
      credits: 0,
      features: new Set(),
      sources: new Set(),
      byOwner: new Map(),
    };
    perUser.set(userId, acc);
    if (active) acc.active = true;
    acc.requests += group.requests;
    acc.credits += group.credits;
    acc.features.add(feature);
    if (source) acc.sources.add(source);
    const ownerKey = `${ownerType}:${ownerId}`;
    const owner = acc.byOwner.get(ownerKey) ?? { ownerType, ownerId, requests: 0, credits: 0, active: false };
    owner.requests += group.requests;
    owner.credits += group.credits;
    if (active) owner.active = true;
    acc.byOwner.set(ownerKey, owner);
    bump(byFeature, feature, group.requests);
    bump(bySource, source ?? UNCLASSIFIED_SOURCE, group.requests);
    bump(byModel, model, group.requests);
    creditsConsumed += group.credits;
  }
  const accs = [...perUser.values()];
  const activeCount = accs.filter(acc => acc.active).length;
  const apiCount = accs.filter(acc => acc.sources.has('api')).length;
  return {
    users,
    perUser,
    activeCount,
    apiCount,
    byFeature,
    bySource,
    byModel,
    creditsConsumed,
    internal: { userIds: [...internalIds].sort(), bySource: internalBySource },
  };
}

/**
 * Rebuilds the user-day rows and the daily row for one UTC day from usageevents. Safe to re-run:
 * every write is an upsert keyed on the day, and rows for users that no longer count are removed.
 */
export async function rollupDay(day: string, options: RollupOptions = {}) {
  const computedAt = options.now ?? new Date();
  const { users, perUser, activeCount, apiCount, byFeature, bySource, byModel, creditsConsumed, internal } =
    await collectDayUsage(day, options);

  const suspectedUsers = await resolveSuspected(
    [...perUser.keys()].map(userId => {
      const created = users.get(userId)?.createdAt;
      return [userId, created ? formatDay(new Date(created)) : undefined] as [string, string | undefined];
    }),
    options
  );
  const ops = [...perUser.entries()].map(([userId, acc]) => {
    const owners = [...acc.byOwner.values()].sort((a, b) => b.requests - a.requests);
    const org = owners.find(o => o.ownerType === 'Organization');
    const user = users.get(userId);
    return {
      updateOne: {
        filter: { day, userId },
        update: {
          ...(!org ? { $unset: { orgId: 1 as const } } : {}),
          $set: {
            day,
            userId,
            ownerType: owners[0].ownerType,
            ...(org ? { orgId: org.ownerId } : {}),
            // Per org, so an org is credited only with the work billed to it (analyticsTopAccounts.ts).
            orgs: owners
              .filter(owner => owner.ownerType === 'Organization')
              .map(owner => ({
                orgId: owner.ownerId,
                requests: owner.requests,
                creditsCharged: owner.credits,
                active: owner.active,
              })),
            requests: acc.requests,
            creditsCharged: acc.credits,
            features: [...acc.features].sort(),
            sources: [...acc.sources].sort(),
            signupDay: user?.createdAt ? formatDay(new Date(user.createdAt)) : undefined,
            suspected: suspectedUsers.has(userId),
            active: acc.active,
          },
        },
        upsert: true,
      },
    };
  });
  for (let i = 0; i < ops.length; i += USER_BATCH) {
    await AnalyticsUserDay.bulkWrite(ops.slice(i, i + USER_BATCH), { ordered: false });
  }
  const existingIds: string[] = await AnalyticsUserDay.distinct('userId', { day }).maxTimeMS(QUERY_DEADLINE_MS);
  const staleIds = existingIds.filter(id => !perUser.has(id));
  for (let i = 0; i < staleIds.length; i += USER_BATCH) {
    await AnalyticsUserDay.deleteMany({ day, userId: { $in: staleIds.slice(i, i + USER_BATCH) } }).maxTimeMS(
      QUERY_DEADLINE_MS
    );
  }

  const { signups, signupsByCountry: signupCountries } = await evaluateSignupDay(day, options);
  const internalIds = { day, userIds: internal.userIds };
  const { monthIds, wau, mau, api, internal: internalWindows } = await windowCounts(day, internalIds);
  const mauCountries = await mauByCountry(day, monthIds);
  const payingSplit = isPayingSnapshotDay(day, computedAt) ? await payingByCountryNow(computedAt) : undefined;
  // The daily row is the backfill completion marker; leave it absent until all dependent windows refresh.
  await refreshLaterWindows(day, internalIds);
  await analyticsDailyRepository.upsertDay(day, {
    signups,
    dau: activeCount,
    wau,
    mau,
    api: { dau: apiCount, wau: api.wau, mau: api.mau },
    requestsByFeature: toRecord(byFeature),
    requestsBySource: toRecord(bySource),
    requestsByModel: toRecord(byModel, ANALYTICS_BY_MODEL_LIMIT),
    creditsConsumed,
    internal: {
      dau: internal.userIds.length,
      ...internalWindows,
      userIds: internal.userIds,
      requestsBySource: toRecord(internal.bySource),
    },
    // upsertDay sets byCountry per key, so a re-roll without a paying snapshot keeps the recorded one.
    byCountry: { mau: mauCountries, signups: signupCountries, ...(payingSplit ? { paying: payingSplit } : {}) },
    computedAt,
  });
  return { day, dau: activeCount, wau, mau, api: { dau: apiCount, ...api } };
}

/** Re-runs signup classification for the trailing days so late signals (dormancy, API use) land. */
export async function reevaluateRecentSignups(yesterday: string, options: RollupOptions = {}) {
  for (let back = 1; back <= SIGNUP_REEVALUATION_DAYS - 1; back++) {
    const day = shiftDay(yesterday, -back);
    const { signups, signupsByCountry: signupCountries } = await evaluateSignupDay(day, options);
    // A row that predates country counts gets only the signup split; its MAU split waits for a re-roll.
    await AnalyticsDaily.updateOne({ day }, { $set: { signups, 'byCountry.signups': signupCountries } }).maxTimeMS(
      QUERY_DEADLINE_MS
    );
  }
}

/** Nightly entry point: recompute the day that just ended, then refresh recent signup classification. */
export async function runNightlyRollup(scheduledTime: string, options: RollupOptions = {}) {
  const scheduled = Date.parse(scheduledTime);
  if (!Number.isFinite(scheduled)) throw new Error('A valid scheduled event time is required');
  const yesterday = formatDay(new Date(scheduled - DAY_MS));
  const result = await rollupDay(yesterday, options);
  await reevaluateRecentSignups(yesterday, options);
  return result;
}
