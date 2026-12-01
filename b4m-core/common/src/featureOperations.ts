import type { CompletionSource } from './types/analytics';

/**
 * Canonical user-facing operations the adoption telemetry records. Bump the version whenever an id is added,
 * renamed or redefined; every recorded operation stores the version it was written under. A renamed id keeps
 * its old name in `aliases` so historical rows still group under the new one.
 */
export const FEATURE_REGISTRY_VERSION = 1;

export const FEATURE_OPERATION_FEATURES = ['chat', 'image_generation', 'image_edit'] as const;
export type FeatureOperationFeature = (typeof FEATURE_OPERATION_FEATURES)[number];

export type FeatureRegistryEntry = {
  label: string;
  /** Former ids of this feature, in operation records or the usage ledger. */
  aliases: readonly string[];
  /** What one attempt is, and the entry points that record it. */
  attempt: string;
  success: string;
};

export const FEATURE_REGISTRY: Record<FeatureOperationFeature, FeatureRegistryEntry> = {
  chat: {
    label: 'Chat',
    aliases: [],
    attempt: 'A chat turn admitted for processing by the web chat or the chat API; a retry of the same turn reuses it.',
    success: 'The turn finished with an answer (not an error, not stopped by the user).',
  },
  image_generation: {
    label: 'Image generation',
    aliases: [],
    attempt: 'An image request admitted by the in-app image send or the image generation API; a batch is one attempt.',
    success: 'At least one image in the request was produced.',
  },
  image_edit: {
    label: 'Image editing',
    aliases: [],
    attempt: 'An edit request admitted by the in-app image edit or the image edit API; a batch is one attempt.',
    success: 'At least one edited image in the request was produced.',
  },
};

/** Canonical id for a current or historical feature id, or undefined when it is not a registered feature. */
export function canonicalFeatureId(id: string): FeatureOperationFeature | undefined {
  for (const feature of FEATURE_OPERATION_FEATURES) {
    if (feature === id || FEATURE_REGISTRY[feature].aliases.includes(id)) return feature;
  }
  return undefined;
}

/** Ids, current and historical, that group under one canonical feature. */
export function featureIdsFor(feature: FeatureOperationFeature): string[] {
  return [feature, ...FEATURE_REGISTRY[feature].aliases];
}

/**
 * `quest`: the outcome is read from the turn the operation created. `jobs`: from the generation jobs carrying
 * the operation id, where any produced output makes the operation a success.
 */
export const FEATURE_OUTCOME_SOURCES = ['quest', 'jobs'] as const;
export type FeatureOutcomeSource = (typeof FEATURE_OUTCOME_SOURCES)[number];

export const FEATURE_OPERATION_OUTCOMES = ['succeeded', 'failed', 'stopped'] as const;
export type FeatureOperationOutcome = (typeof FEATURE_OPERATION_OUTCOMES)[number];

export type FeatureOperationClient = Exclude<CompletionSource, 'system'>;
export const FEATURE_OPERATION_CLIENTS = [
  'web',
  'cli',
  'desktop',
  'api',
  'agent',
  'mcp',
] as const satisfies readonly FeatureOperationClient[];

export interface IFeatureOperation {
  feature: FeatureOperationFeature;
  /** The quest id: stable across the user's retries of the same operation. */
  operationId: string;
  userId: string;
  client: FeatureOperationClient;
  outcomeSource: FeatureOutcomeSource;
  registryVersion: number;
  attempts: number;
  firstAttemptAt: Date;
  lastAttemptAt: Date;
  /** Absent while the operation is unresolved, and again after a retry until that retry settles. */
  outcome?: FeatureOperationOutcome;
  /** The quest or job error code of a failed operation. */
  outcomeReason?: string;
  outcomeAt?: Date;
}

/**
 * Outcome of a settled quest, or undefined while it is still running. A failed turn is `type: 'error'` whatever its
 * status; a user stop leaves `status: 'stopped'` without an error.
 */
export function questFeatureOutcome(quest: {
  status?: string;
  type?: string;
  errorCode?: string;
}): { outcome: FeatureOperationOutcome; reason?: string } | undefined {
  if (quest.type === 'error') return { outcome: 'failed', reason: quest.errorCode ?? 'error' };
  if (quest.status === 'done') return { outcome: 'succeeded' };
  if (quest.status === 'stopped') return { outcome: 'stopped' };
  return undefined;
}

/**
 * Release history entries an admin records per feature. Each entry sets the feature's availability and eligibility
 * from its effective UTC day until the next entry; `withdrawn` makes it unavailable.
 */
export const FEATURE_RELEASE_KINDS = ['launch', 'rollout', 'change', 'withdrawn'] as const;
export type FeatureReleaseKind = (typeof FEATURE_RELEASE_KINDS)[number];

/** `unknown` when the plan restriction is not recorded; only `everyone` lets an eligible population be counted. */
export const FEATURE_RELEASE_PLANS = ['everyone', 'paid', 'admins', 'unknown'] as const;
export type FeatureReleasePlans = (typeof FEATURE_RELEASE_PLANS)[number];

export const FEATURE_RELEASE_NOTE_MAX = 500;

export interface IFeatureRelease {
  feature: FeatureOperationFeature;
  kind: FeatureReleaseKind;
  /** YYYY-MM-DD (UTC); the entry applies from the start of this day. */
  effectiveDay: string;
  /** Clients the feature is available on; empty means every client. */
  clients: FeatureOperationClient[];
  plans: FeatureReleasePlans;
  note: string;
  createdBy: string;
}
