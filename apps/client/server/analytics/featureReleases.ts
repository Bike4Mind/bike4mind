import { AnalyticsUserDay, FeatureRelease } from '@bike4mind/database';
import type { FeatureOperationFeature } from '@bike4mind/common';
import type {
  AdoptionEligibility,
  AdoptionRelease,
  AdoptionReleaseEntry,
  FeatureAdoption,
  FeatureAdoptionQuery,
} from '@client/app/utils/featureAdoption';

export type ReleaseHistory = Map<FeatureOperationFeature, AdoptionReleaseEntry[]>;

/** Every feature's history, oldest first; entries on one day apply in the order they were recorded. */
export async function loadReleaseHistory(deadlineMs: number): Promise<ReleaseHistory> {
  const rows = await FeatureRelease.find({})
    .sort({ effectiveDay: 1, createdAt: 1, _id: 1 })
    .lean()
    .maxTimeMS(deadlineMs);
  const history: ReleaseHistory = new Map();
  for (const row of rows) {
    const entries = history.get(row.feature) ?? [];
    entries.push({
      id: String(row._id),
      kind: row.kind,
      effectiveDay: row.effectiveDay,
      clients: row.clients,
      plans: row.plans,
      note: row.note,
      createdAt: new Date(row.createdAt ?? 0).toISOString(),
    });
    history.set(row.feature, entries);
  }
  return history;
}

type ClientScope = FeatureAdoptionQuery['client'];

const appliesTo = (entry: AdoptionReleaseEntry, client: ClientScope) =>
  client === 'all' || entry.clients.length === 0 || (entry.clients as string[]).includes(client);

function stateOn(entries: AdoptionReleaseEntry[], day: string, client: ClientScope): AdoptionEligibility | null {
  const entry = entries.filter(row => row.effectiveDay <= day).at(-1);
  if (!entry) return null;
  return {
    available: entry.kind !== 'withdrawn' && appliesTo(entry, client),
    clients: entry.clients,
    plans: entry.plans,
  };
}

/** Entries that touch the client, plus the ones that narrowed it away (the entry before them applied). */
function scopeToClient(entries: AdoptionReleaseEntry[], client: ClientScope): AdoptionReleaseEntry[] {
  if (client === 'all') return entries;
  return entries.filter((row, index) => appliesTo(row, client) || (index > 0 && appliesTo(entries[index - 1], client)));
}

/**
 * A population is only countable when the whole period ran under one known state that opened the feature to every
 * active user: no client or plan restriction (ledger client attribution and plan history are not reliable enough to
 * narrow it), and the query not narrowed to one client.
 */
export function populationCountable(
  period: Omit<AdoptionRelease['current'], 'eligiblePopulation'>,
  query: Pick<FeatureAdoptionQuery, 'client'>
): boolean {
  const state = period.eligibility;
  return (
    !!state &&
    !period.changedWithin &&
    state.available &&
    state.clients.length === 0 &&
    state.plans === 'everyone' &&
    query.client === 'all'
  );
}

/** Launch, per-period eligibility and maturity of the comparison, from the recorded history alone. */
export function summarizeRelease(
  entries: AdoptionReleaseEntry[],
  window: FeatureAdoption['window'],
  populations: { current: number | null; previous: number | null },
  query: Pick<FeatureAdoptionQuery, 'client'>
): AdoptionRelease {
  const { client } = query;
  const scoped = scopeToClient(entries, client);
  const launchedOn =
    client === 'all'
      ? (entries.find(row => row.kind === 'launch')?.effectiveDay ?? null)
      : (entries.find(row => row.kind !== 'withdrawn' && appliesTo(row, client))?.effectiveDay ?? null);
  const period = (from: string, to: string) => ({
    eligibility: stateOn(entries, from, client),
    changedWithin: scoped.some(row => row.effectiveDay > from && row.effectiveDay <= to),
  });
  const current = period(window.from, window.to);
  const previous = period(window.previousFrom, window.previousTo);
  const maturity =
    launchedOn === null
      ? 'unknown'
      : launchedOn > window.previousFrom
        ? 'immature'
        : scoped.some(row => row.effectiveDay > window.previousFrom && row.effectiveDay <= window.to)
          ? 'eligibility_changed'
          : 'mature';
  return {
    launchedOn,
    maturity,
    latestEligibility: stateOn(entries, window.to, client),
    current: { ...current, eligiblePopulation: populationCountable(current, query) ? populations.current : null },
    previous: { ...previous, eligiblePopulation: populationCountable(previous, query) ? populations.previous : null },
    history: entries,
  };
}

export const POPULATION_USER_LIMIT = 20_000;

export type PopulationGroup = { _id: { userId: string; previous: boolean } };

/**
 * Distinct users with any rolled-up activity in each period, or null when either period has more than
 * POPULATION_USER_LIMIT of them, so the audience check stays bounded.
 */
export async function loadActiveUsers(
  window: FeatureAdoption['window'],
  deadlineMs: number
): Promise<PopulationGroup[] | null> {
  const groups = await AnalyticsUserDay.aggregate<{ current: PopulationGroup[]; previous: PopulationGroup[] }>([
    { $match: { day: { $gte: window.previousFrom, $lte: window.to }, requests: { $gt: 0 } } },
    { $group: { _id: { userId: '$userId', previous: { $lt: ['$day', window.from] } } } },
    {
      $facet: {
        current: [{ $match: { '_id.previous': false } }, { $limit: POPULATION_USER_LIMIT + 1 }],
        previous: [{ $match: { '_id.previous': true } }, { $limit: POPULATION_USER_LIMIT + 1 }],
      },
    },
  ])
    .allowDiskUse(true)
    .option({ maxTimeMS: deadlineMs });
  const { current = [], previous = [] } = groups[0] ?? {};
  return current.length > POPULATION_USER_LIMIT || previous.length > POPULATION_USER_LIMIT
    ? null
    : [...current, ...previous];
}
