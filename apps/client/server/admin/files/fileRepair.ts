import {
  FILE_REPAIR_GROUP_LIMIT,
  FILE_REPAIR_GROUP_WINDOW_MS,
  OWNER_ACTION_VECTORIZE_CAUSES,
  TooManyRequestsError,
  VECTOR_REPAIR_MIN_AGE_MS,
  VECTORIZE_FAILURE_CAUSES,
  type FileRepairGroup,
  type FileRepairRetryResult,
  type FileRepairSummary,
  type VectorizeFailureCause,
} from '@bike4mind/common';
import { cacheRepository, fabFileRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';

const ENQUEUE_CONCURRENCY = 10;

const windowKey = (cause: VectorizeFailureCause) => `admin-file-repair:${cause}`;

export async function summarizeFileRepair(now: Date = new Date()): Promise<FileRepairSummary> {
  const rows = await fabFileRepository.countVectorRepairGroups(new Date(now.getTime() - VECTOR_REPAIR_MIN_AGE_MS));
  const totals: FileRepairSummary['totals'] = { repairing: 0, readyToRetry: 0, waitingOnOwner: 0 };
  const byCause = new Map<
    VectorizeFailureCause,
    Omit<FileRepairGroup, 'retryAvailableAt' | 'oldestAt'> & { oldest: Date }
  >();

  for (const row of rows) {
    const ownerMustAct = OWNER_ACTION_VECTORIZE_CAUSES.includes(row.cause);
    if (ownerMustAct && !row.running) totals.waitingOnOwner += row.count;
    else if (row.gaveUp) totals.readyToRetry += row.count;
    else totals.repairing += row.count;
    // A running repair has no current cause, so it appears in the total only.
    if (row.running) continue;

    const group = byCause.get(row.cause) ?? {
      cause: row.cause,
      repairing: 0,
      gaveUp: 0,
      ownerMustAct,
      oldest: row.oldestAt,
    };
    if (row.gaveUp) group.gaveUp += row.count;
    else group.repairing += row.count;
    if (row.oldestAt < group.oldest) group.oldest = row.oldestAt;
    byCause.set(row.cause, group);
  }

  const groups = await Promise.all(
    VECTORIZE_FAILURE_CAUSES.flatMap(cause => {
      const group = byCause.get(cause);
      return group ? [group] : [];
    }).map(async ({ oldest, ...group }) => {
      const window = group.ownerMustAct ? null : await cacheRepository.findByKey(windowKey(group.cause));
      return { ...group, oldestAt: oldest.toISOString(), retryAvailableAt: window?.expiresAt?.toISOString() ?? null };
    })
  );
  return { totals, groups, checkedAt: now.toISOString() };
}

/**
 * Sends the oldest files of one cause back through the chunk queue, free of credits, each with a fresh
 * set of automatic tries. Takes the group's hourly slot, and gives it back if nothing was queued.
 */
export async function retryFileRepairGroup(
  cause: VectorizeFailureCause,
  recordRequest: (candidateCount: number) => Promise<void>
): Promise<FileRepairRetryResult> {
  if (OWNER_ACTION_VECTORIZE_CAUSES.includes(cause))
    throw new BadRequestError('Only the file owner can fix this cause');

  const queueUrl = getSourceQueueUrl('fabFileChunkQueue');
  if (!queueUrl) throw new Error('Chunk queue URL not found');

  const attemptedAt = new Date();
  const candidates = await fabFileRepository.findVectorRepairRetryCandidates(
    cause,
    new Date(attemptedAt.getTime() - VECTOR_REPAIR_MIN_AGE_MS),
    FILE_REPAIR_GROUP_LIMIT
  );
  if (candidates.length === 0) throw new BadRequestError('No files in this group can be retried');

  const key = windowKey(cause);
  const slot = await cacheRepository.tryAddWithinLimitFixedWindow(key, 1, 1, FILE_REPAIR_GROUP_WINDOW_MS);
  if (!slot.success) {
    throw new TooManyRequestsError('This group was retried less than an hour ago', {
      retryAfter: Math.max(1, Math.ceil((slot.expiresAt.getTime() - Date.now()) / 1000)),
    });
  }

  try {
    await recordRequest(candidates.length);
  } catch (error) {
    await cacheRepository.deleteByKey(key);
    throw error;
  }

  let retried = 0;
  let failed = 0;
  const retryOne = async ({ id, userId }: (typeof candidates)[number]) => {
    try {
      const previous = await fabFileRepository.claimVectorizeRetry(id, attemptedAt, { cause, userId });
      if (!previous) return;
      try {
        await sendToQueue(queueUrl, {
          fabFileId: id,
          userId,
          repair: true,
          retryAttemptedAt: attemptedAt.getTime(),
        });
        retried++;
      } catch (err) {
        await fabFileRepository.restoreVectorizeRetry(id, attemptedAt, previous);
        throw err;
      }
    } catch (error) {
      failed++;
      Logger.error('[fileRepair] failed to retry a file', { fabFileId: id, error });
    }
  };

  for (let i = 0; i < candidates.length; i += ENQUEUE_CONCURRENCY) {
    await Promise.all(candidates.slice(i, i + ENQUEUE_CONCURRENCY).map(retryOne));
  }

  if (retried === 0) {
    await cacheRepository.deleteByKey(key);
    if (failed > 0) throw new Error('No file could be queued for retry');
    // The listed files stopped matching this group before the claim.
    throw new BadRequestError('No files in this group can be retried');
  }
  return { retried, failed };
}
