import {
  FEATURE_REGISTRY_VERSION,
  questFeatureOutcome,
  type ClientSurface,
  type FeatureOperationClient,
  type FeatureOperationFeature,
  type FeatureOutcomeSource,
  type IGenerationJobDocument,
} from '@bike4mind/common';
import { assertUniqueIndexes } from '@bike4mind/database/uniqueIndexes';
import {
  FeatureOperation,
  FeatureOperationCoverage,
  markFeatureCoverage,
  recordFeatureAttempt,
  recordFeatureOutcome,
} from '@bike4mind/database/models/analytics/FeatureOperationModel';
import { Quest } from '@bike4mind/database/models/content/QuestModel';
import { generationJobRepository } from '@bike4mind/database/models/ai/GenerationJobModel';
import type { Logger } from '@bike4mind/observability';
import type { IChatCompletionServiceOptions } from '@bike4mind/services/llm';
import { recordFeatureUsed } from './featureUsed';

// Coverage is written once per feature per process.
const covered = new Set<FeatureOperationFeature>();

/**
 * Record one admitted attempt at a user operation. Analytics only: never throws, so a lost row can only make a
 * reported rate unavailable or lower-coverage, never fail the request.
 */
export async function recordFeatureOperationAttempt(
  input: {
    feature: FeatureOperationFeature;
    operationId: string;
    userId: string;
    client: FeatureOperationClient;
    outcomeSource: FeatureOutcomeSource;
    /** Set when an MCP tool call dispatched the request: that call counts itself as the API request. */
    countedByCaller?: boolean;
  },
  logger: Logger
): Promise<void> {
  try {
    // Racing first upserts rely on these unique indexes to leave one row per operation and per feature.
    await Promise.all([
      assertUniqueIndexes(FeatureOperation, [{ operationId: 1, feature: 1 }]),
      assertUniqueIndexes(FeatureOperationCoverage, [{ feature: 1 }]),
    ]);
    const at = new Date();
    await recordFeatureAttempt({ ...input, registryVersion: FEATURE_REGISTRY_VERSION, at });
    if (!covered.has(input.feature)) {
      await markFeatureCoverage(input.feature, at);
      covered.add(input.feature);
    }
  } catch (error) {
    logger.warn('[feature-operations] failed to record an attempt', { feature: input.feature, error });
  }
}

/** Count a completed answer: `api_request` for the api and mcp clients, `chat` for the clients a person uses. */
export async function recordCompletionUsed(
  { userId, client }: { userId: string; client: ClientSurface },
  logger: Logger
): Promise<void> {
  const feature = client === 'api' || client === 'mcp' ? 'api_request' : 'chat';
  await recordFeatureUsed({ feature, userId, client }, logger);
}

/**
 * The `onFeatureUsed` callback for one chat turn. Await `flush` once the turn has ended, whatever its outcome: the
 * turn does not wait for the callback, and a Lambda may freeze after it returns.
 */
export function createTurnFeatureReporter(
  { userId, client, impersonated }: { userId: string; client?: ClientSurface; impersonated?: boolean },
  logger: Logger
): { onFeatureUsed: NonNullable<IChatCompletionServiceOptions['onFeatureUsed']>; flush: () => Promise<void> } {
  const pending: Promise<void>[] = [];
  return {
    onFeatureUsed: feature => {
      if (!impersonated) pending.push(recordFeatureUsed({ feature, userId, ...(client && { client }) }, logger));
    },
    flush: async () => {
      await Promise.all(pending);
    },
  };
}

async function recordOperationUsed(
  operation: { operationId: string; outcomeSource: FeatureOutcomeSource; feature?: FeatureOperationFeature },
  logger: Logger
): Promise<void> {
  const row = await FeatureOperation.findOne(operation, {
    feature: 1,
    userId: 1,
    client: 1,
    countedByCaller: 1,
  }).lean();
  if (!row) return;
  const { feature, userId, client } = row;
  if (feature !== 'chat') {
    await recordFeatureUsed({ feature, userId, ...(client !== 'agent' && { client }) }, logger);
  } else if (client !== 'agent' && !row.countedByCaller) {
    await recordCompletionUsed({ userId, client }, logger);
  }
}

/** Settle the operation a quest backs from the quest's terminal state; a quest still running is left unresolved. */
export async function settleFeatureOperationFromQuest(questId: string, logger: Logger): Promise<void> {
  try {
    const quest = await Quest.findById(questId, { status: 1, type: 1, errorCode: 1 }).lean();
    const settled = quest && questFeatureOutcome(quest);
    if (!settled) return;
    const recorded = await recordFeatureOutcome({
      operationId: questId,
      outcomeSource: 'quest',
      outcome: settled.outcome,
      reason: settled.reason,
      at: new Date(),
    });
    if (recorded && settled.outcome === 'succeeded') {
      await recordOperationUsed({ operationId: questId, outcomeSource: 'quest' }, logger);
    }
  } catch (error) {
    logger.warn('[feature-operations] failed to settle a quest operation', { questId, error });
  }
}

/**
 * Settle an in-app image operation from one of its terminal jobs. A job with no recorded operation settles nothing,
 * but a delivered image still counts as a use of the feature.
 */
export async function settleFeatureOperationFromJob(job: IGenerationJobDocument, logger: Logger): Promise<void> {
  if (job.kind !== 'image') return;
  const outcome =
    job.state === 'succeeded'
      ? 'succeeded'
      : job.state === 'failed' || job.state === 'blocked'
        ? 'failed'
        : job.state === 'cancelled'
          ? 'stopped'
          : undefined;
  if (!outcome) return;
  const feature = job.payload.request.mode === 'edit' ? 'image_edit' : 'image_generation';
  try {
    if (job.questId) {
      const operation = { feature, operationId: job.questId, outcomeSource: 'jobs' } as const;
      const recorded = await recordFeatureOutcome({
        ...operation,
        outcome,
        reason: outcome === 'failed' ? (job.error?.code ?? job.state) : undefined,
        at: new Date(),
      });
      if (recorded) {
        if (outcome === 'succeeded' && !job.notCounted) await recordOperationUsed(operation, logger);
        return;
      }
    }
    if (outcome !== 'succeeded' || job.impersonated || job.notCounted) return;
    // Only POST /api/image-jobs writes a jobs-backed attempt row, and it sets no idempotency key; the image tools
    // always key a quest's job. So a keyless quest job may be ahead of its row, whose settle counts it.
    if (job.questId && !job.client && !job.idempotencyKey) return;
    await recordFeatureUsed({ feature, userId: job.requestedBy, ...(job.client && { client: job.client }) }, logger);
  } catch (error) {
    logger.warn('[feature-operations] failed to settle a job operation', { jobId: job.id, error });
  }
}

/**
 * Settle from jobs created before their attempt row was written: a job whose terminal handling ran first found no row
 * to settle, and nothing settles it again. Jobs still running settle through the terminal hook as usual.
 */
export async function settleFeatureOperationFromJobs(jobIds: string[], logger: Logger): Promise<void> {
  try {
    const jobs = await Promise.all(jobIds.map(id => generationJobRepository.findById(id)));
    for (const job of jobs) if (job) await settleFeatureOperationFromJob(job, logger);
  } catch (error) {
    logger.warn('[feature-operations] failed to settle job operations', { error });
  }
}
