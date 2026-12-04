import {
  FEATURE_REGISTRY_VERSION,
  questFeatureOutcome,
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

/** Settle the operation a quest backs from the quest's terminal state; a quest still running is left unresolved. */
export async function settleFeatureOperationFromQuest(questId: string, logger: Logger): Promise<void> {
  try {
    const quest = await Quest.findById(questId, { status: 1, type: 1, errorCode: 1 }).lean();
    const settled = quest && questFeatureOutcome(quest);
    if (!settled) return;
    await recordFeatureOutcome({
      operationId: questId,
      outcomeSource: 'quest',
      outcome: settled.outcome,
      reason: settled.reason,
      at: new Date(),
    });
  } catch (error) {
    logger.warn('[feature-operations] failed to settle a quest operation', { questId, error });
  }
}

/** Settle an in-app image operation from one of its terminal jobs; a job with no recorded operation is ignored. */
export async function settleFeatureOperationFromJob(job: IGenerationJobDocument, logger: Logger): Promise<void> {
  if (job.kind !== 'image' || !job.questId) return;
  const outcome =
    job.state === 'succeeded'
      ? 'succeeded'
      : job.state === 'failed' || job.state === 'blocked'
        ? 'failed'
        : job.state === 'cancelled'
          ? 'stopped'
          : undefined;
  if (!outcome) return;
  try {
    await recordFeatureOutcome({
      feature: job.payload.request.mode === 'edit' ? 'image_edit' : 'image_generation',
      operationId: job.questId,
      outcomeSource: 'jobs',
      outcome,
      reason: outcome === 'failed' ? (job.error?.code ?? job.state) : undefined,
      at: new Date(),
    });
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
