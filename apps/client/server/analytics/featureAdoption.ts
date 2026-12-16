import type { PipelineStage } from 'mongoose';
import { FeatureOperation, FeatureOperationCoverage, UsageEvent } from '@bike4mind/database';
import type { FeatureOperationFeature, FeatureOperationOutcome } from '@bike4mind/common';
import { aiAccessDeniedMessage } from '@bike4mind/services/userService/accountState';
import {
  isCountedUser,
  loadCountingContext,
  loadUserFlags,
  type CountingContext,
  type UserFlags,
} from '@bike4mind/server-utils/analytics/signupCohort';
import {
  ADOPTION_FEATURES,
  ADOPTION_LABELS,
  ADOPTION_RECEIPTS_PAGE_SIZE,
  type AdoptionOutcomeCounts,
  type AdoptionReceipt,
  type AdoptionReceiptsQuery,
  type FeatureAdoption,
  type FeatureAdoptionQuery,
} from '@client/app/utils/featureAdoption';
import { formatDay, shiftDay } from '@bike4mind/server-utils/analytics/analyticsRollup';
import {
  loadActiveUsers,
  loadReleaseHistory,
  populationCountable,
  summarizeRelease,
  type PopulationGroup,
  type ReleaseHistory,
} from './featureReleases';

const DEADLINE_MS = 15_000;
/**
 * Distinct users across both periods that one adoption read may return. Each pipeline collapses to one document per
 * user, so the cap scales with people rather than people x features x periods. Matches POPULATION_USER_LIMIT in
 * ./featureReleases, which bounds the same loadUserFlags audience check.
 */
export const ADOPTION_USER_LIMIT = 20_000;
export class FeatureAdoptionQueryError extends Error {}
export class FeatureAdoptionCapacityError extends Error {}
export class FeatureAdoptionNotFoundError extends Error {}

export function adoptionWindow(query: FeatureAdoptionQuery, now: Date): FeatureAdoption['window'] {
  const today = formatDay(now);
  const to = query.end ?? shiftDay(today, -1);
  try {
    if (shiftDay(to, 0) !== to || to >= today) throw new Error();
  } catch {
    throw new FeatureAdoptionQueryError('End date must be a valid complete UTC day before today.');
  }
  const from = shiftDay(to, 1 - query.days);
  return { from, to, previousFrom: shiftDay(from, -query.days), previousTo: shiftDay(from, -1) };
}

/** One document per user carrying that user's per-feature, per-period groups, so $limit bounds distinct users. */
export type UserGroups<T> = { _id: string; groups: T[] };

const perUser: PipelineStage[] = [
  { $group: { _id: '$_id.userId', groups: { $push: '$$ROOT' } } },
  { $limit: ADOPTION_USER_LIMIT + 1 },
];

export type AdoptionGroup = {
  _id: { userId: string; feature: (typeof ADOPTION_FEATURES)[number]; previous: boolean };
  operations: number;
};

export function adoptionPipeline(query: FeatureAdoptionQuery, window: FeatureAdoption['window']): PipelineStage[] {
  return [
    {
      $match: {
        status: 'ok',
        feature: { $in: [...ADOPTION_FEATURES] },
        source: { $ne: 'system' },
        requestId: { $type: 'string', $ne: '' },
        userId: { $type: 'string', $ne: '' },
        'run.role': { $ne: 'worker' },
        'run.purpose': { $nin: ['title', 'compaction', 'suggestion', 'explore', 'review', 'approval'] },
        'requestMeta.operation': { $exists: false },
        createdAt: {
          $gte: new Date(`${window.previousFrom}T00:00:00Z`),
          $lt: new Date(`${shiftDay(window.to, 1)}T00:00:00Z`),
        },
      },
    },
    // A retry crossing the period boundary belongs to its first successful settlement in the read window.
    {
      $group: {
        _id: { userId: '$userId', feature: '$feature', requestId: '$requestId' },
        at: { $min: '$createdAt' },
        sources: { $addToSet: { $ifNull: ['$source', 'unknown'] } },
      },
    },
    {
      $addFields: {
        client: { $cond: [{ $eq: [{ $size: '$sources' }, 1] }, { $arrayElemAt: ['$sources', 0] }, 'unknown'] },
      },
    },
    ...(query.client === 'all' ? [] : [{ $match: { client: query.client } }]),
    {
      $group: {
        _id: {
          userId: '$_id.userId',
          feature: '$_id.feature',
          previous: { $lt: ['$at', new Date(`${window.from}T00:00:00Z`)] },
        },
        operations: { $sum: 1 },
      },
    },
    ...perUser,
  ];
}

export type OutcomeGroup = {
  _id: { userId: string; feature: FeatureOperationFeature; previous: boolean };
  outcomes: { outcome: FeatureOperationOutcome | null; reason: string | null; operations: number }[];
};

/** Recorded attempts and outcomes, assigned to the period of the operation's first attempt. */
export function outcomesPipeline(query: FeatureAdoptionQuery, window: FeatureAdoption['window']): PipelineStage[] {
  return [
    {
      $match: {
        feature: { $in: [...ADOPTION_FEATURES] },
        firstAttemptAt: {
          $gte: new Date(`${window.previousFrom}T00:00:00Z`),
          $lt: new Date(`${shiftDay(window.to, 1)}T00:00:00Z`),
        },
        ...(query.client === 'all' ? {} : { client: query.client }),
      },
    },
    {
      $group: {
        _id: {
          userId: '$userId',
          feature: '$feature',
          previous: { $lt: ['$firstAttemptAt', new Date(`${window.from}T00:00:00Z`)] },
          outcome: { $ifNull: ['$outcome', null] },
          reason: { $ifNull: ['$outcomeReason', null] },
        },
        operations: { $sum: 1 },
      },
    },
    {
      $group: {
        _id: { userId: '$_id.userId', feature: '$_id.feature', previous: '$_id.previous' },
        outcomes: { $push: { outcome: '$_id.outcome', reason: '$_id.reason', operations: '$operations' } },
      },
    },
    ...perUser,
  ];
}

function outcomeCounts(groups: OutcomeGroup[]): AdoptionOutcomeCounts {
  const reasons = new Map<string, number>();
  const counts = { attempted: 0, succeeded: 0, failed: 0, stopped: 0, unresolved: 0 };
  for (const { outcome, reason, operations } of groups.flatMap(group => group.outcomes)) {
    counts.attempted += operations;
    if (outcome === null) counts.unresolved += operations;
    else counts[outcome] += operations;
    if (outcome === 'failed') reasons.set(reason ?? 'unknown', (reasons.get(reason ?? 'unknown') ?? 0) + operations);
  }
  return {
    ...counts,
    users: new Set(groups.map(group => group._id.userId)).size,
    failureReasons: [...reasons]
      .map(([reason, operations]) => ({ reason, operations }))
      .sort((a, b) => b.operations - a.operations || a.reason.localeCompare(b.reason)),
  };
}

/** Analytics account classification plus its access exclusions, shared by the aggregate and its receipts. */
export function isInAudience(
  query: Pick<FeatureAdoptionQuery, 'accounts'>,
  user: UserFlags | undefined,
  context: CountingContext
): boolean {
  if (user && aiAccessDeniedMessage(user) !== null) return false;
  const external = isCountedUser(user, context);
  return query.accounts === 'all' || external === (query.accounts === 'external');
}

const tooManyUsers = () =>
  new FeatureAdoptionCapacityError('Too many users to classify. Choose a shorter period or a single client.');

const distinctUsers = (groups: { _id: { userId: string } }[]) => new Set(groups.map(group => group._id.userId)).size;

export function summarizeAdoption(
  query: FeatureAdoptionQuery,
  window: FeatureAdoption['window'],
  groups: AdoptionGroup[],
  users: Map<string, UserFlags>,
  context: CountingContext,
  outcomeGroups: OutcomeGroup[] = [],
  coverage: Map<FeatureOperationFeature, Date> = new Map(),
  releases: ReleaseHistory = new Map(),
  activeUsers: PopulationGroup[] | null = []
): FeatureAdoption {
  if (distinctUsers(groups) > ADOPTION_USER_LIMIT || distinctUsers(outcomeGroups) > ADOPTION_USER_LIMIT) {
    throw tooManyUsers();
  }
  const inAudience = (userId: string) => isInAudience(query, users.get(userId), context);
  const eligible = groups.filter(group => inAudience(group._id.userId));
  const eligibleOutcomes = outcomeGroups.filter(group => inAudience(group._id.userId));
  const population = (previous: boolean) =>
    activeUsers && activeUsers.filter(group => group._id.previous === previous && inAudience(group._id.userId)).length;
  const populations = { current: population(false), previous: population(true) };
  const features = ADOPTION_FEATURES.map(feature => {
    const since = coverage.get(feature);
    const covers = (day: string) => !!since && since <= new Date(`${day}T00:00:00Z`);
    const recorded = eligibleOutcomes.filter(group => group._id.feature === feature);
    const currentRecorded = covers(window.from) ? recorded.filter(group => !group._id.previous) : null;
    const contributions = new Map<
      string,
      { userId: string; operations: number; previousOperations: number; attempts: number; attemptSuccesses: number }
    >();
    const contribution = (userId: string) => {
      const row = contributions.get(userId) ?? {
        userId,
        operations: 0,
        previousOperations: 0,
        attempts: 0,
        attemptSuccesses: 0,
      };
      contributions.set(userId, row);
      return row;
    };
    for (const group of eligible.filter(row => row._id.feature === feature)) {
      const row = contribution(group._id.userId);
      if (group._id.previous) row.previousOperations += group.operations;
      else row.operations += group.operations;
    }
    for (const group of currentRecorded ?? []) {
      const row = contribution(group._id.userId);
      for (const { outcome, operations } of group.outcomes) {
        row.attempts += operations;
        if (outcome === 'succeeded') row.attemptSuccesses += operations;
      }
    }
    const rows = [...contributions.values()].sort((a, b) => a.userId.localeCompare(b.userId));
    const successfulUsers = rows.filter(row => row.operations > 0).length;
    const previousUsers = rows.filter(row => row.previousOperations > 0).length || null;
    return {
      feature,
      label: ADOPTION_LABELS[feature],
      successfulUsers,
      previousUsers,
      userChange: previousUsers === null ? null : successfulUsers - previousUsers,
      successfulOperations: rows.reduce((sum, row) => sum + row.operations, 0),
      repeatUsers:
        previousUsers === null ? null : rows.filter(row => row.operations > 0 && row.previousOperations > 0).length,
      repeatDenominator: previousUsers,
      release: summarizeRelease(releases.get(feature) ?? [], window, populations, query),
      outcomes: {
        coverageSince: since?.toISOString() ?? null,
        current: currentRecorded && outcomeCounts(currentRecorded),
        previous: covers(window.previousFrom) ? outcomeCounts(recorded.filter(group => group._id.previous)) : null,
      },
      users: rows,
    };
  });
  return { query, window, coverage: 'unknown', populationOverBudget: activeUsers === null, features };
}

export async function getFeatureAdoption(query: FeatureAdoptionQuery, now = new Date()): Promise<FeatureAdoption> {
  const window = adoptionWindow(query, now);
  const [ledgerUsers, outcomeUsers, coverage, context, releases] = await Promise.all([
    UsageEvent.aggregate<UserGroups<AdoptionGroup>>(adoptionPipeline(query, window))
      .allowDiskUse(true)
      .option({ maxTimeMS: DEADLINE_MS }),
    FeatureOperation.aggregate<UserGroups<OutcomeGroup>>(outcomesPipeline(query, window))
      .allowDiskUse(true)
      .option({ maxTimeMS: DEADLINE_MS }),
    loadFeatureCoverage(),
    loadCountingContext(),
    loadReleaseHistory(DEADLINE_MS),
  ]);
  if (ledgerUsers.length > ADOPTION_USER_LIMIT || outcomeUsers.length > ADOPTION_USER_LIMIT) throw tooManyUsers();
  const groups = ledgerUsers.flatMap(user => user.groups);
  const outcomeGroups = outcomeUsers.flatMap(user => user.groups);
  const activeUsers = needsPopulation(query, window, releases) ? await loadActiveUsers(window, DEADLINE_MS) : [];
  const userIds = new Set([...groups, ...outcomeGroups, ...(activeUsers ?? [])].map(group => group._id.userId));
  const users = await loadUserFlags([...userIds], DEADLINE_MS);
  return summarizeAdoption(query, window, groups, users, context, outcomeGroups, coverage, releases, activeUsers);
}

function needsPopulation(
  query: FeatureAdoptionQuery,
  window: FeatureAdoption['window'],
  releases: ReleaseHistory
): boolean {
  return [...releases.values()].some(entries => {
    const { current, previous } = summarizeRelease(entries, window, { current: null, previous: null }, query);
    return populationCountable(current, query) || populationCountable(previous, query);
  });
}

export async function loadFeatureCoverage(): Promise<Map<FeatureOperationFeature, Date>> {
  const rows = await FeatureOperationCoverage.find({}, { feature: 1, since: 1 }).lean().maxTimeMS(DEADLINE_MS);
  return new Map(rows.map(row => [row.feature, row.since]));
}

/**
 * One user's recorded operations for a feature over both periods, newest first. The user must belong to the
 * selected audience, so a drill-down never shows someone the aggregate excluded.
 */
export async function getAdoptionReceipts(
  query: AdoptionReceiptsQuery,
  now = new Date()
): Promise<{ receipts: AdoptionReceipt[]; nextCursor: string | null }> {
  const window = adoptionWindow(query, now);
  const [context, users] = await Promise.all([loadCountingContext(), loadUserFlags([query.userId], DEADLINE_MS)]);
  if (!isInAudience(query, users.get(query.userId), context)) {
    throw new FeatureAdoptionNotFoundError('No such user in the selected audience.');
  }
  const from = new Date(`${window.from}T00:00:00Z`);
  // 'unknown' is an adoption bucket, not a stored client, so IFeatureOperation cannot type it; it matches no row.
  const clientFilter: Record<string, unknown> = query.client === 'all' ? {} : { client: query.client };
  const rows = await FeatureOperation.find({
    userId: query.userId,
    feature: query.feature,
    firstAttemptAt: {
      $gte: new Date(`${window.previousFrom}T00:00:00Z`),
      $lt: new Date(`${shiftDay(window.to, 1)}T00:00:00Z`),
    },
    ...clientFilter,
    ...(query.cursor ? { _id: { $lt: query.cursor } } : {}),
  })
    .sort({ _id: -1 })
    .limit(ADOPTION_RECEIPTS_PAGE_SIZE + 1)
    .lean()
    .maxTimeMS(DEADLINE_MS);
  const page = rows.slice(0, ADOPTION_RECEIPTS_PAGE_SIZE);
  return {
    receipts: page.map(row => ({
      id: String(row._id),
      operationId: row.operationId,
      client: row.client,
      outcomeSource: row.outcomeSource,
      registryVersion: row.registryVersion,
      attempts: row.attempts,
      firstAttemptAt: row.firstAttemptAt.toISOString(),
      lastAttemptAt: row.lastAttemptAt.toISOString(),
      outcome: row.outcome ?? null,
      outcomeReason: row.outcomeReason ?? null,
      previous: row.firstAttemptAt < from,
    })),
    nextCursor: rows.length > ADOPTION_RECEIPTS_PAGE_SIZE ? String(page.at(-1)?._id) : null,
  };
}
