import { createHash } from 'node:crypto';
import {
  bindEmbeddingModel,
  buildEmbeddingRegistry,
  embeddingBackendForModel,
  resolveEmbeddingWithKeylessFallback,
} from '@bike4mind/utils/embeddingProviders';
import {
  FabFileSourceType,
  ModelBackend,
  isTerminalCreditRefusal,
  SupportedEmbeddingModelSchema,
  type VectorizeFailureCause,
  OWNER_ACTION_VECTORIZE_CAUSES,
  usdToCredits,
  usdToCreditsStochastic,
} from '@bike4mind/common';
import { getVector, getVectors } from '@bike4mind/server-utils/managers/fabFileManager';
import {
  adminSettingsRepository,
  apiKeyRepository,
  cacheRepository,
  dataLakeBatchRepository,
  dataLakeRepository,
  embeddingCacheRepository,
  fabFileChunkRepository,
  fabFileRepository,
  organizationRepository,
  scopedSettingsRepository,
  spendFreezeRepository,
  usageEventRepository,
  User,
  withTransaction,
} from '@bike4mind/database';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import { z } from 'zod';
import {
  ChunkSchema,
  EmbeddingAuthError,
  isEmbeddingAuthError,
  EmbeddingSpaceConflictError,
  isEmbeddingSpaceConflictError,
  getAtlasIndexForModel,
  FabFileChunkSearchIndex,
} from '@bike4mind/fab-pipeline';
import { selfHostOpenSearchEnabled } from '@bike4mind/db-core';
import {
  apiKeyService,
  dataLakeService,
  embeddingCacheService,
  fabFilesService,
  fileEmbeddingService,
  isOperationalBillingEnabled,
  recordOperationalUsage,
  spendFreezeService,
} from '@bike4mind/services';
import type { Logger } from '@bike4mind/observability';
import { reserveRequestCredits, type CreditReservation } from '@bike4mind/server-utils/billing/reserveRequestCredits';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import { activePlanResolver } from '@bike4mind/server-utils/entitlements/activeSubscriptions';
import { getEmbeddingModelCost, provenancePayloadShape } from '@bike4mind/common';
import {
  finalizeBatchIfComplete,
  completedBatchStatus,
  deferFailureIfRetryable,
} from '@bike4mind/server-utils/dataLakes/dataLakeBatchProgress';
import { notifySlackIndexingComplete } from '@workers/queueHandlers/notifySlackIndexingComplete';
import {
  FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT,
  FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC,
} from '@bike4mind/server-utils/utils/sqsDelivery';
import { returnRecordForRedelivery } from '@bike4mind/server-utils/utils/sqsRedelivery';
import {
  dispatchWithLogger,
  MARK_PAUSED_MAX_ATTEMPTS,
  MARK_PAUSED_RETRY_DELAY_MS,
} from '@bike4mind/server-utils/queueHandlers/utils';
import { isConvergenceHalted } from '@bike4mind/server-utils/dataLakes/convergenceKillSwitch';
import { makeDataLakeSpendNotifier } from '@workers/utils/dataLakeSpendNotifier';
import { getSettingsByNames } from '@bike4mind/utils';

import { Resource } from 'sst';

const VectorizePayload = z.object({
  chunkId: z.string().optional(),
  chunk: ChunkSchema.optional(),
  chunkIds: z.array(z.string()).optional(),
  userId: z.string(),
  fabFileId: z.string(),
  embeddingModel: SupportedEmbeddingModelSchema,
  batchSize: z.number().optional(),
  // A server-initiated repair: runs like any vectorize but charges the owner no credits.
  repair: z.boolean().optional(),
  // A free run that must still fit the owner's embedding window: a Retry of a refused file.
  enforceSpendWindow: z.boolean().optional(),
  // Provenance for the convergence kill switch (#1676), forwarded from the chunk handler. Absent
  // => user work, which is never halted.
  ...provenancePayloadShape,
});

/**
 * Redelivery delay for a rate-window denial that did not say when its window resets: one window.
 * The floor currently dominates (windows are about a minute, below it), so this only matters if a
 * window ever outlasts the floor.
 */
const RATE_DENIAL_FALLBACK_DELAY_MS = 60_000;
/**
 * Spread for that redelivery. The subscription runs up to its reserved concurrency in parallel, so
 * a saturated window denies a herd at once; a window's worth of jitter keeps them from re-arriving
 * together and saturating it again.
 */
const RATE_DENIAL_JITTER_SECONDS = 60;

/**
 * Seconds before a rate-denied delivery comes back: the window's reset, but never sooner than
 * FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC, so the queue's few deliveries still span as
 * many rate windows as a thrown failure's did. Jitter is added on top by returnRecordForRedelivery.
 * The floor currently dominates (rate windows are about a minute, below it), so the window reset
 * only matters if a window ever outlasts the floor.
 */
export function rateDenialRedeliveryDelaySeconds(retryAfterMs: number | undefined): number {
  const windowResetSeconds = Math.ceil((retryAfterMs ?? RATE_DENIAL_FALLBACK_DELAY_MS) / 1000);
  return Math.max(FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC, windowResetSeconds);
}

/**
 * Names one embedding job for the per-user window: the file, the model and the exact uncached
 * texts. A redelivery of the same job reuses its reservation; a re-index of changed content or at
 * another chunk size is new work and reserves again.
 */
function fileEmbeddingReservationId(fabFileId: string, embeddingModel: string, missTexts: readonly string[]): string {
  const digest = createHash('sha256').update(missTexts.join('\u0000')).digest('hex');
  return `${fabFileId}:${embeddingModel}:${digest}`;
}

/** Best-effort: a failed release must not mask the error that triggered it. */
async function releaseFileEmbeddingWindow(
  grant: fileEmbeddingService.FileEmbeddingWindowGrant | null,
  cause: string,
  logger: Logger
): Promise<void> {
  if (!grant) return;
  try {
    await grant.release();
    logger.warn(`[fileEmbeddingWindow] released reservation after ${cause}`);
  } catch (releaseErr) {
    logger.warn(`[fileEmbeddingWindow] failed to release reservation after ${cause}: ${releaseErr}`);
  }
}

const isFileEmbeddingLimitUnresolved = (err: unknown): boolean =>
  err instanceof fileEmbeddingService.FileEmbeddingLimitResolutionError;

/** The category stored with a failure. Order matters: owner-only causes are never auto-repaired. */
function classifyVectorizeFailure(err: unknown, fromProvider: boolean): VectorizeFailureCause {
  const code = (err as { additionalInfo?: { errorCode?: unknown } } | null)?.additionalInfo?.errorCode;
  if (code === 'insufficient_credits') return 'credits';
  if (
    isTerminalCreditRefusal(err) ||
    isAiAccessRefusal(err) ||
    // Every window refusal: a free repair takes no reservation, so retrying one would lift the limit.
    err instanceof fileEmbeddingService.FileEmbeddingSpendDeniedError ||
    (err instanceof dataLakeService.EmbeddingSpendDeniedError && !err.retryable)
  ) {
    return 'access';
  }
  if (err instanceof Error && err.name.startsWith('Mongo')) return 'database';
  if (fromProvider || isEmbeddingAuthError(err) || isEmbeddingSpaceConflictError(err)) return 'provider';
  return 'other';
}

async function accountVectorizeCompletion(batchId: string, fabFileId: string, userId: string, logger: Logger) {
  const batch = await withTransaction(async () => {
    const claimed = await dataLakeBatchRepository.claimFileStatus(
      batchId,
      fabFileId,
      ['chunking', 'uploaded', 'pending'],
      'complete'
    );
    if (claimed) return dataLakeBatchRepository.incrementCounter(batchId, 'vectorizedFiles');

    // Full coverage resolves any prior failure on this manifest entry.
    const owner = { fabFileId, errorPrefix: '' };
    await dataLakeBatchRepository.reopenFinalizedWithErrors(batchId, owner);
    return dataLakeBatchRepository.revertFileFailure(batchId, fabFileId, 'complete', {
      errorPrefix: owner.errorPrefix,
      alsoIncrement: { vectorizedFiles: 1 },
    });
  });
  // A retry can find the manifest already updated if its predecessor died before finalizing.
  await finalizeBatchIfComplete(batch ?? (await dataLakeBatchRepository.findById(batchId)), logger);
  if (!batch) return;

  await sendToClient(userId, Resource.websocket.managementEndpoint, {
    action: 'data_lake_batch_progress',
    batchId,
    vectorizedFiles: batch.vectorizedFiles,
    status: completedBatchStatus(batch),
  }).catch(err => logger.error(`Error notifying batch vectorize progress for ${fabFileId}: ${err}`));
}

export const dispatch = dispatchWithLogger(async (event, context, logger) => {
  const body = event.Records[0].body;
  const payload = VectorizePayload.parse(JSON.parse(body));
  const { userId, fabFileId, embeddingModel: requestedEmbeddingModel } = payload;

  // Support both single chunk (backward compat) and batch processing
  const isBatch = payload.chunkIds && payload.chunkIds.length > 0;
  const chunkIds = isBatch ? payload.chunkIds! : [payload.chunkId!];

  // Runtime validation for embedding model
  if (!requestedEmbeddingModel || typeof requestedEmbeddingModel !== 'string') {
    throw new Error(`Invalid embedding model: ${requestedEmbeddingModel}`);
  }

  logger.updateMetadata({
    chunkIds: isBatch ? chunkIds : chunkIds[0],
    userId,
    fabFileId,
    batchSize: chunkIds.length,
  });

  logger.log('====================================');
  logger.log(
    `Started fab file generate embeddings queue handler (${isBatch ? 'BATCH' : 'single'} mode, ${chunkIds.length} chunks)`
  );
  logger.log('====================================');

  const user = await User.findById(userId);
  if (!user) throw new NotFoundError('User not found');

  const existingFabFile = await fabFileRepository.shareable.findAccessibleById(user, fabFileId);
  if (!existingFabFile) {
    logger.log(`FabFile not found: ${fabFileId}, skipping vectorization`);
    return;
  }

  if (
    payload.repair &&
    existingFabFile.vectorizeFailureCause &&
    OWNER_ACTION_VECTORIZE_CAUSES.includes(existingFabFile.vectorizeFailureCause)
  ) {
    logger.log(`FabFile ${fabFileId} now requires owner action, skipping repair`);
    return;
  }

  // Tag data-lake vectorize logs with the batch id for incident triage (the lake is derivable
  // from the batch). dataLakeId isn't on the FabFile and isn't worth an extra read here.
  if (existingFabFile.batchId) logger.updateMetadata({ batchId: existingFabFile.batchId });

  // Idempotency: if the file is already fully vectorized, this is a duplicate SQS delivery.
  // Skip to avoid double-counting batch counters. (Per CLAUDE.md - queue handlers must be idempotent.)
  if (
    existingFabFile.vectorized &&
    existingFabFile.chunkCount &&
    existingFabFile.vectorizedChunkCount === existingFabFile.chunkCount
  ) {
    if (existingFabFile.batchId) {
      await accountVectorizeCompletion(existingFabFile.batchId, fabFileId, userId, logger);
    }
    logger.log(`FabFile ${fabFileId} already vectorized, skipping duplicate message`);
    return;
  }

  // Convergence kill switch (#1676): re-checked here so the switch bites vectorize messages already
  // fanned out before it flipped. Placed AFTER the already-vectorized guard above so a completed
  // file is never touched, and before the embedding work (user work short-circuits in
  // isConvergenceHalted before any settings read). Unlike a chunk message, a dropped vectorize
  // message does NOT auto-resume - not because a chunk message could not resume it (any redelivery
  // for an already-chunked file does, via resumeVectorizeEnqueue in fabFileChunk) but because
  // nothing produces one: the stranded sweep selects on vectorizeEnqueueFailedAt, which this branch
  // never stamps, and the repair sweep (buildVectorRepairScanFilter) skips stall-flagged files.
  // So flag the file, to keep the abandoned, chunked-but-unvectorized state enumerable and
  // reprocessable (POST /api/files/reprocess re-drives it and clears the note).
  if (
    await isConvergenceHalted(
      { origin: payload.origin, lakeId: payload.lakeId },
      {
        adminSettings: adminSettingsRepository,
        scopedSettings: scopedSettingsRepository,
        dataLakes: dataLakeRepository,
      },
      logger
    )
  ) {
    // Retried in-process, then FAILED to SQS rather than acked - the same trade the chunk handler
    // makes, for the same reason and with the same bound. This marker is the only thing that makes an
    // abandoned chunked-but-unvectorized file ENUMERABLE (the rebuild door selects on it), so acking a
    // lost write leaves a file that reports as "still indexing" forever with no repair offered.
    // fabFileVectorizeQueue sets `dlq: { retry: 3 }` with a 6-minute visibility timeout, and its DLQ
    // is in DLQ_DESCRIPTORS and dlqRegistry, so a persistent failure alarms and is replayable instead
    // of vanishing. Nothing destructive has run in this branch, so a redelivery is idempotent - and
    // the already-vectorized guard above means a resumed file is never re-embedded.
    for (let attempt = 1; attempt <= MARK_PAUSED_MAX_ATTEMPTS; attempt++) {
      try {
        await fabFileRepository.update({ id: fabFileId, chunkStallReason: 'vectorizePaused', isVectorizing: false });
        break;
      } catch (err) {
        if (attempt === MARK_PAUSED_MAX_ATTEMPTS) {
          logger.error(
            `Failed to flag convergence-paused fabFile ${fabFileId} after ${MARK_PAUSED_MAX_ATTEMPTS} ` +
              `attempts; failing the delivery so SQS retries rather than stranding it unenumerable: ${err}`
          );
          throw err;
        }
        await new Promise(resolve => setTimeout(resolve, MARK_PAUSED_RETRY_DELAY_MS * attempt));
      }
    }
    logger.log(
      `[convergenceKillSwitch] Paused background vectorize work for fabFileId ${fabFileId}` +
        (payload.lakeId ? ` (lake ${payload.lakeId})` : '') +
        ' - kill switch on; message dropped, file flagged for reprocessing (no automatic resume)'
    );
    return;
  }

  const fabFileChunks = await Promise.all(chunkIds.map(id => fabFileChunkRepository.findById(id)));

  const validChunks = fabFileChunks.filter((chunk, index): chunk is NonNullable<typeof chunk> => {
    if (!chunk) {
      logger.log(`FabFileChunk not found: ${chunkIds[index]} for FabFile ${fabFileId}, skipping`);
      return false;
    }
    return true;
  });

  if (validChunks.length === 0) {
    logger.log('No valid chunks to vectorize');
    return;
  }

  logger.log(`Processing ${validChunks.length} valid chunks`);

  // Identifies a failure that came from the embedding provider, for its cause category.
  let providerFailure: unknown;

  // Wrap main processing in try/catch so batch failure counters get updated.
  // Without this, batches with failures hang in 'processing' forever because the
  // completion check (vectorizedFiles + failedFiles >= totalFiles) never fires.
  try {
    const apiKeyTable = await apiKeyService.getEffectiveLLMApiKeys(
      userId,
      { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames },
      { logger }
    );

    // Only pass the credential the chosen provider needs. A missing one is not fatal here:
    // the factory surfaces it when an embed call is made, which is where the batch's
    // failure counters can record it. Bedrock needs none and authenticates via AWS.
    //
    // A keyless cloud stage resolves to Bedrock instead of failing every chunk (see
    // resolveEmbeddingWithKeylessFallback). Everything downstream keys off `embeddingModel` -
    // the cache key, the cost estimate, the Atlas width guard and both chunk stamps - so binding
    // it to the model actually used is what keeps a fallback from mislabelling the corpus.
    const { config: embeddingConfig, model: embeddingModel } = resolveEmbeddingWithKeylessFallback(
      requestedEmbeddingModel,
      apiKeyTable
    );
    if (embeddingModel !== requestedEmbeddingModel) {
      // Files already embedded with the requested model mean a lost credential, not a keyless
      // stage: a substitute would land this file where searches over the rest cannot reach it.
      if (await fabFileRepository.hasVectorizedFileInEmbeddingSpace(requestedEmbeddingModel)) {
        throw new EmbeddingAuthError(
          embeddingBackendForModel(requestedEmbeddingModel),
          `No credential for ${requestedEmbeddingModel}, which files on this deployment are already ` +
            `embedded with; refusing to embed with the keyless ${embeddingModel}, which searches could not ` +
            `match against them. Restore the credential and re-index the file.`
        );
      }
      logger.warn(`No credential for ${requestedEmbeddingModel}; embedding with keyless ${embeddingModel} instead`);
    }

    // Refuse to open a SECOND vector space in a file that already holds one (#2791). The
    // substitution above is resolved independently per message and a file's chunks fan out across
    // many of them, so a credential appearing or lapsing mid-ingest otherwise splits one file
    // across two spaces at two widths - each message individually doing the most useful thing
    // available to it. Placed upstream of the cache, the spend gate and every embed call: the harm
    // is the spend, not just the write, and redelivery is far cheaper than a full re-embed.
    //
    // Checked UNCONDITIONALLY, not just when the substitution fired: in the credential-APPEARING
    // direction a message resolves exactly the model it requested and is still the one that would
    // open a second space, because the file's existing vectors are the substituted ones.
    //
    // An empty result means no LABELED vectors - NOT necessarily an unembedded file. Chunks written
    // before per-chunk labeling carry a vector and no model, so a fully embedded file of that
    // vintage reads empty here and is waved through into a second space. The guard inherits that
    // blind spot from the read rather than introducing it (this handler checked nothing before),
    // and cannot separate it from the normal first-message case, which also reads empty and must
    // proceed. A file that already spans two spaces may likewise continue in either one: that
    // damage predates this guard and blocking it would only strand the file short of the stamp
    // that reports it.
    //
    // This closes the sequential window a rotation actually lands in. Messages running concurrently
    // on a file with no vectors yet can all read empty and still split it; resolveFileLabel remains
    // the backstop that refuses to label what slips through.
    const existingEmbeddingSpaces = await fabFileChunkRepository.distinctEmbeddingModelsByFabFileId(fabFileId);
    if (existingEmbeddingSpaces.length > 0 && !existingEmbeddingSpaces.includes(embeddingModel)) {
      throw new EmbeddingSpaceConflictError(embeddingModel, existingEmbeddingSpaces);
    }

    const requiredProvider = embeddingBackendForModel(embeddingModel);

    const embeddingService = buildEmbeddingRegistry(embeddingConfig);

    const embeddingProvider = bindEmbeddingModel(embeddingService, embeddingModel);

    // Pre-flight: filter out chunks that exceed the model's context window.
    // These cannot be embedded and would cause the entire batch to fail.
    // Chunks stored before chunking fixes may have this issue.
    const contextWindow = embeddingProvider.maxInputTokens;
    // Retries and rollup-only repairs may receive chunks that already committed their vector.
    const vectorlessChunks = validChunks.filter(chunk => !chunk.vector?.length);
    const embeddableChunks = vectorlessChunks.filter(chunk => {
      if (chunk.tokenCount > contextWindow) {
        logger.warn(
          `Chunk ${chunk.id} skipped: tokenCount ${chunk.tokenCount} exceeds model context window ${contextWindow}. ` +
            `This chunk will not be searchable. Re-upload the file to re-chunk it correctly.`
        );
        return false;
      }
      return true;
    });

    const skippedCount = vectorlessChunks.length - embeddableChunks.length;
    if (skippedCount > 0) {
      logger.warn(`Skipped ${skippedCount} oversized chunk(s) out of ${vectorlessChunks.length} without vectors`);
    }

    const texts = embeddableChunks.map(chunk => chunk.text);
    const tokenCounts = embeddableChunks.map(chunk => chunk.tokenCount);

    logger.log(`Generating embeddings for ${texts.length} texts (checking cache first)`);

    const cacheChecks = await Promise.all(
      texts.map(text => embeddingCacheService.getEmbedding(text, embeddingModel, { cache: embeddingCacheRepository }))
    );

    const cacheMisses: Array<{ index: number; text: string; tokenCount: number }> = [];
    const vectors: number[][] = new Array(texts.length);

    cacheChecks.forEach((cached, index) => {
      if (cached) {
        vectors[index] = cached;
      } else {
        cacheMisses.push({ index, text: texts[index], tokenCount: tokenCounts[index] });
      }
    });

    const cacheHitCount = texts.length - cacheMisses.length;
    logger.log(`Cache hits: ${cacheHitCount}/${texts.length}, generating ${cacheMisses.length} new embeddings`);

    if (cacheMisses.length > 0) {
      const missTexts = cacheMisses.map(m => m.text);
      const missTokenCounts = cacheMisses.map(m => m.tokenCount);

      // Ahead of every reservation, lake or not, billable or not: a freeze applies with credits off too.
      // The refusal is a terminal credit refusal, so the failure path below fails the file and consumes the message.
      await spendFreezeService.assertSpendNotFrozen(
        spendFreezeSubjectForRequest(
          { user, apiKeyInfo: existingFabFile.apiKeyId ? { keyId: existingFabFile.apiKeyId } : undefined },
          user.organizationId ? String(user.organizationId) : null
        ),
        { db: { spendFreezes: spendFreezeRepository } }
      );

      // COST GOVERNANCE GATE - data-lake work, resolved by MEMBERSHIP rather than by batchId
      // alone (see resolveIngestSpendScope for why those differ, and why the tag-joined members
      // a bulk rebuild selects used to slip past this entirely). This is the single point where a
      // provider embedding call spends a lake owner's money and the platform's provider quota, so
      // it sits downstream of the cache (hits are free) and upstream of every embed call. A
      // denial throws and rides the existing failure path below: the file is marked failed
      // with the gate's user-safe reason and the batch still reaches a terminal state.
      // Captured for the release-on-failure below: a reservation whose provider call never
      // succeeded must be given back, or provider blips permanently poison the lake's
      // LIFETIME meter (x3 under SQS redelivery, each attempt reserving again).
      let grantedReservation: {
        estimatedMicroUsd: number;
        batchId?: string;
        dataLakeId?: string;
        owner?: dataLakeService.LakeSpendOwner;
      } | null = null;
      const spendScope = await dataLakeService.resolveIngestSpendScope(
        existingFabFile,
        { dataLakeBatches: dataLakeBatchRepository, dataLakes: dataLakeRepository },
        logger
      );
      if (spendScope) {
        const missTokens = missTokenCounts.reduce((sum, n) => sum + n, 0);
        // Ceil, never round: a spend meter may overcount a fraction of a micro-USD, not under.
        const estimatedMicroUsd = Math.ceil(getEmbeddingModelCost(embeddingModel, missTokens) * 1_000_000);
        // The gate resolves the lake's cost tier itself (#1675) - it needs the lake's ownership,
        // which only `dataLakeId` can reach, so passing the id is what enables the tier here.
        const { owner } = await dataLakeService.enforceEmbeddingSpendGate({
          estimatedMicroUsd,
          estimatedTokens: missTokens,
          batchId: spendScope.batchId,
          dataLakeId: spendScope.dataLakeId,
          db: {
            adminSettings: adminSettingsRepository,
            cache: cacheRepository,
            dataLakes: dataLakeRepository,
            dataLakeBatches: dataLakeBatchRepository,
          },
          logger,
          notify: makeDataLakeSpendNotifier(logger),
        });
        grantedReservation = {
          estimatedMicroUsd,
          batchId: spendScope.batchId,
          dataLakeId: spendScope.dataLakeId,
          owner,
        };
        logger.log(`[spendGate] granted ~${estimatedMicroUsd} microUSD for ${missTokens} tokens`);
      }

      // Work outside a data lake has no spend gate, so it is billed to the uploader under the
      // operational billing policy, reserved up front so a holder who cannot cover it never embeds.
      const missTokenTotal = missTokenCounts.reduce((sum, n) => sum + n, 0);
      const missCostUsd = getEmbeddingModelCost(embeddingModel, missTokenTotal);
      let creditReservation: CreditReservation | null = null;
      let billingOrganization: Awaited<ReturnType<typeof organizationRepository.findById>> = null;
      let fileWindowGrant: fileEmbeddingService.FileEmbeddingWindowGrant | null = null;
      // An automatic repair charges the owner nothing and skips their window; the account block and
      // the administrator pause are still asserted directly. A Retry of a refused file keeps the window.
      if (!spendScope && payload.repair) {
        assertAiAccessAllowed(user);
        await fileEmbeddingService.assertFileEmbeddingNotPaused({ adminSettings: adminSettingsRepository }, logger);
      }
      if (!spendScope && (!payload.repair || payload.enforceSpendWindow)) {
        // Per-user window, reserved before any credit hold so a refused file is never charged.
        // Released on every caught failure before the embed succeeds; a crash before release is
        // covered by the reservation id, which a redelivery of the same job reuses.
        fileWindowGrant = await fileEmbeddingService.enforceFileEmbeddingSpendWindow({
          userId,
          reservationId: fileEmbeddingReservationId(fabFileId, embeddingModel, missTexts),
          estimatedMicroUsd: Math.ceil(missCostUsd * 1_000_000),
          estimatedTokens: missTokenTotal,
          db: { adminSettings: adminSettingsRepository, cache: cacheRepository },
          logger,
        });
        let requiresBillingAdmission = false;
        try {
          billingOrganization = user.organizationId ? await organizationRepository.findById(user.organizationId) : null;
          requiresBillingAdmission =
            missCostUsd > 0 &&
            (await isOperationalBillingEnabled({ adminSettings: adminSettingsRepository }, logger, {
              user,
              organization: billingOrganization,
              activePlans: activePlanResolver,
            }));
        } catch (err) {
          logger.warn('embedding-billing-check-retry', {
            fabFileId,
            error: err instanceof Error ? err.message : String(err),
          });
          await releaseFileEmbeddingWindow(fileWindowGrant, 'billing check failure', logger);
          throw new Error('File indexing is temporarily unavailable. Re-index the file to try again.', { cause: err });
        }
        if (requiresBillingAdmission) {
          try {
            // An owner Retry inside the window still needs daily cap and key spend admission.
            // The zero-credit path runs those checks without holding or debiting credits.
            const reservation = await reserveRequestCredits({
              req: { user, headers: {}, logger },
              requiredCredits: payload.repair ? 0 : usdToCredits(missCostUsd),
              enforceCredits: !payload.repair,
              featureLabel: 'file indexing',
              ...(existingFabFile.apiKeyId && { spendFreezeApiKey: { keyId: existingFabFile.apiKeyId } }),
            });
            if (!payload.repair) creditReservation = reservation;
          } catch (err) {
            await releaseFileEmbeddingWindow(fileWindowGrant, 'billing admission refusal', logger);
            throw err;
          }
        }
      }

      let newVectors: number[][];
      try {
        if (missTexts.length === 1) newVectors = [await getVector(embeddingProvider, missTexts[0])];
        else if (embeddingBackendForModel(embeddingModel) === ModelBackend.OpenAI)
          newVectors = (await embeddingProvider.embed(missTexts)).vectors;
        else newVectors = await getVectors(embeddingProvider, missTexts);
      } catch (providerErr) {
        providerFailure = providerErr;
        await creditReservation?.refund();
        await releaseFileEmbeddingWindow(fileWindowGrant, 'provider failure', logger);
        // The provider call failed, so the reserved money was never spent: return it to the
        // run, lake and owner meters (the platform period window drains on its own). Scoped to EXACTLY the
        // provider call - a failure after embeddings succeeded is real spend and stays
        // metered. Best-effort: a release failure must not mask the provider error, and a
        // hard crash before reaching here still leaks (which is why the per-lake meter also
        // has an admin reset).
        if (grantedReservation) {
          const { estimatedMicroUsd, batchId, dataLakeId, owner } = grantedReservation;
          try {
            // batchId is absent for a tag-joined member: there was no run meter to reserve
            // from, so there is none to give back either.
            const releasedRun = batchId
              ? await dataLakeBatchRepository.releaseEmbeddingSpend(batchId, estimatedMicroUsd)
              : true;
            const releasedLake = dataLakeId
              ? await dataLakeRepository.releaseEmbeddingSpend(dataLakeId, estimatedMicroUsd)
              : true;
            logger.warn(
              `[spendGate] released ~${estimatedMicroUsd} microUSD after provider failure ` +
                `(run: ${releasedRun}, lake: ${releasedLake})`
            );
          } catch (releaseErr) {
            logger.error(`[spendGate] failed to release reservation after provider failure: ${releaseErr}`);
          } finally {
            // Separate from the run/lake release so a throw there cannot strand the owner window.
            // releaseOwnerEmbeddingSpend never throws.
            if (owner) {
              await dataLakeService.releaseOwnerEmbeddingSpend({
                owner,
                estimatedMicroUsd,
                cache: cacheRepository,
                logger,
              });
            }
          }
        }
        throw providerErr;
      }

      // Ledger the ingestion spend (cost attribution). Only for lake-scoped work - a
      // cache-hit-only run never reaches this block, so cache hits already never produce
      // a row. dataLakeId can still be undefined here (batch?.dataLakeId), which just
      // writes an unattributed row - harmless, since dataLakeId is optional on UsageEvent.
      // bypassCreditBilling: true because this spend is already governed by the dedicated
      // spend-lever/gate above; debiting credits on top of it would double-charge.
      if (grantedReservation) {
        // Best-effort like the ledger write below it - by this point the embeddings are
        // already paid for and the reservation committed, with no release path from here (that
        // is scoped strictly to the provider try/catch above). An unguarded rejection here would
        // throw the whole run to failed/redelivered over a org lookup, double-charging the lake
        // meter and writing a second ledger row for work that already succeeded.
        const organization = user.organizationId
          ? await organizationRepository.findById(user.organizationId).catch(() => null)
          : null;
        // SQS redelivery can double-write this row if the embedding-cache write above has not
        // landed before the container freezes - the same double-count the lake meter already
        // accepts above, so the ledger and meter at least drift together.
        await recordOperationalUsage(
          {
            // Correlation id, not a billing key (bypassCreditBilling is set below): a tag-joined
            // member has no batch to correlate to, so the file itself is the run unit.
            requestId: grantedReservation.batchId ?? fabFileId,
            user,
            organization,
            dataLakeId: grantedReservation.dataLakeId,
            feature: 'embedding',
            provider: requiredProvider,
            model: embeddingModel,
            inputTokens: missTokenCounts.reduce((sum, n) => sum + n, 0),
            costUsd: grantedReservation.estimatedMicroUsd / 1_000_000,
            source: 'system',
            bypassCreditBilling: true,
          },
          {
            db: { usageEvents: usageEventRepository, adminSettings: adminSettingsRepository },
            logger,
          }
        ).catch(err => logger.warn(`[recordOperationalUsage] ingestion spend record failed: ${err}`));
      } else {
        // Past this point the embeddings are paid for, so neither write may fail the file.
        const settledCredits = creditReservation
          ? await creditReservation
              .settle(usdToCreditsStochastic(missCostUsd), {
                type: 'text_generation_usage',
                sessionId: fabFileId,
                questId: fabFileId,
                model: embeddingModel,
                inputTokens: missTokenTotal,
                outputTokens: 0,
                source: 'system',
                ...(existingFabFile.apiKeyId ? { apiKeyId: existingFabFile.apiKeyId } : {}),
              })
              .catch(err => {
                logger.error(`[fabFileVectorize] credit settlement failed for ${fabFileId}: ${err}`);
                return 0;
              })
          : undefined;
        await recordOperationalUsage(
          {
            requestId: fabFileId,
            user,
            organization: billingOrganization,
            feature: 'embedding',
            provider: requiredProvider,
            model: embeddingModel,
            inputTokens: missTokenTotal,
            costUsd: missCostUsd,
            source: 'system',
            settledCredits,
            // Without this the recorder debits the owner itself when nothing was reserved.
            ...(payload.repair && { bypassCreditBilling: true }),
          },
          { db: { usageEvents: usageEventRepository, adminSettings: adminSettingsRepository }, logger }
        ).catch(err => logger.warn(`[recordOperationalUsage] file indexing spend record failed: ${err}`));
      }

      await Promise.all(
        cacheMisses.map(async (miss, i) => {
          vectors[miss.index] = newVectors[i];
          // Store in cache (fire and forget)
          embeddingCacheService
            .setEmbedding(miss.text, embeddingModel, newVectors[i], miss.tokenCount, {
              cache: embeddingCacheRepository,
            })
            .catch(error => {
              logger.log(`Warning: Failed to cache embedding: ${error}`);
            });
        })
      );
    }

    logger.log(`Successfully generated embeddings: ${cacheHitCount} from cache, ${cacheMisses.length} newly generated`);

    // Guards against a future Atlas index/chunk-vector width mismatch (e.g. a Voyage model
    // called with a non-default outputDimension): a chunk written at the wrong width would
    // silently corrupt that model's shared Atlas index once embeddingModel is stamped on it.
    // Validated up front, so a bad vector fails the message before a transaction is opened.
    const expectedDimensions = getAtlasIndexForModel(embeddingModel)?.numDimensions;
    if (expectedDimensions !== undefined) {
      embeddableChunks.forEach((chunk, index) => {
        const vector = vectors[index];
        if (vector.length !== expectedDimensions) {
          throw new Error(
            `Chunk ${chunk.id} vector has ${vector.length} dimensions, expected ${expectedDimensions} for model ${embeddingModel}`
          );
        }
      });
    }

    const indexesToOpenSearch = selfHostOpenSearchEnabled();

    // Write this message's chunk vectors in a transaction, one at a time: run in parallel, each first
    // operation carries startTransaction and the server rejects all but one, so no Promise.all here.
    await withTransaction(async () => {
      for (const [index, chunk] of embeddableChunks.entries()) {
        chunk.vector = vectors[index];
        // The model THIS message resolved, written beside the vector it produced and in the same
        // transaction, so a chunk's label can never name a model other than the one its vector
        // came from. A file's chunks are fanned across several messages that each resolve
        // independently, so if a credential appears or lapses mid-ingest the halves genuinely
        // differ in model AND width; labeling per message is what keeps each one honest and lets
        // the file-complete stamp detect the split instead of flattening it (see
        // stampChunkEmbeddingModel and updateEmbeddingModel).
        chunk.embeddingModel = embeddingModel;
        // Index residency, recorded per MESSAGE - see IFabFileChunk.retrievalIndexModel.
        // Deliberately written BEFORE the fail-open OpenSearch write it predicts: removing from
        // an index that holds nothing is a no-op, missing one orphans documents forever.
        if (indexesToOpenSearch) chunk.retrievalIndexModel = embeddingModel;
        await fabFileChunkRepository.update({
          id: chunk.id,
          vector: chunk.vector,
          embeddingModel: chunk.embeddingModel,
          ...(indexesToOpenSearch ? { retrievalIndexModel: chunk.retrievalIndexModel } : {}),
        });
      }
    });

    // Self-host OpenSearch dual-write: outside the transaction (an OpenSearch write cannot be
    // rolled back with Mongo) and fail-open (an indexing failure leaves the chunk scan-only, not
    // failed - the Mongo write above already succeeded and is the source of truth).
    if (indexesToOpenSearch) {
      // Two separate fail-open steps, each logged under its own message: an index failure and a
      // confirm failure are different root causes (a broken index write vs. a broken Mongo write
      // for a document that IS in the index) and a shared log line would send whoever is on call
      // to the wrong system.
      let indexedChunkIds: string[] | null = null;
      try {
        // `embeddingModel` is already set on these chunks by the transaction above, which is also
        // what mapDocument reads to build the right per-model index document.
        indexedChunkIds = await FabFileChunkSearchIndex.indexChunks(embeddableChunks);
      } catch (error) {
        logger.warn(`Self-host OpenSearch indexing failed for FabFile ${fabFileId}, chunks remain scan-only`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (indexedChunkIds) {
        try {
          // Confirmed residency, the read path's ANN eligibility signal - written only for the
          // chunks the index actually accepted. Cannot be folded into the pre-write
          // `retrievalIndexModel` above: see IFabFileChunk.retrievalIndexConfirmedModel. Retried
          // once: an index write that just succeeded should not leave a file permanently
          // ANN-ineligible over one transient Mongo blip, and the write is idempotent.
          try {
            await fabFileChunkRepository.confirmRetrievalIndexed(indexedChunkIds, embeddingModel);
          } catch {
            await fabFileChunkRepository.confirmRetrievalIndexed(indexedChunkIds, embeddingModel);
          }
          // A chunk dispatched but NOT confirmed (rejected by mapDocument, or rolled back by
          // indexChunks' own per-batch cleanup) must not keep a stale confirm from an earlier
          // delivery of this same message.
          const notIndexed = embeddableChunks.map(chunk => chunk.id).filter(id => !indexedChunkIds.includes(id));
          if (notIndexed.length > 0) {
            await fabFileChunkRepository.clearRetrievalIndexConfirmed(notIndexed, embeddingModel);
          }
        } catch (error) {
          logger.warn(
            `Self-host OpenSearch residency confirmation failed for FabFile ${fabFileId} despite a ` +
              `successful index write; chunks remain scan-only`,
            { error: error instanceof Error ? error.message : String(error) }
          );
        }
      }
    }

    // Recompute vectorizedChunkCount (terminal = has-vector OR oversized) AND the lake-health rollups
    // (#1666, only truly vector-bearing chunks - P3) from SOURCE in ONE pass rather than `+=`. With
    // multiple vectorize messages per file, an SQS redelivery of an already-processed message would
    // otherwise double-count and prematurely cross chunkCount; recompute-from-source is idempotent.
    // One aggregate, not two, because `vector` is in no index so each pass fetches every chunk row.
    const {
      terminalChunkCount: vectorizedChunkCount,
      embeddedChunkCount,
      embeddedCharCount,
    } = await fabFileChunkRepository.computeChunkVectorRollup(fabFileId, contextWindow);
    const fabFile = await fabFileRepository.shareable.findAccessibleById(user, fabFileId);
    if (!fabFile) {
      // Deleted while this message was running: nothing left to finalize, and a retry cannot succeed.
      logger.log(`FabFile ${fabFileId} was deleted during vectorization, skipping`);
      return;
    }

    // >= with chunkCount>0 guard so an under-counted chunk can't permanently block completion.
    const vectorsPendingSince = existingFabFile.vectorsPendingSince ?? null;
    const isFileVectorized = !!fabFile.chunkCount && vectorizedChunkCount >= fabFile.chunkCount;

    if (isFileVectorized) {
      // Stamp every chunk with its embeddingModel only once the WHOLE file is vectorized - a
      // partial stamp mid-batch would let the Atlas cutover read path treat a still-vectorizing
      // file as ready. Folds the `vectorized: true` flip into the SAME transaction as the stamp:
      // writing it separately first would reopen the exact gap the stamp's own transaction
      // closes, just one level up - a crash between the two writes would mark the file vectorized
      // with no stamp, and the idempotency check below would then never retry it.
      const stamped = await fabFilesService.stampChunkEmbeddingModel(
        fabFileId,
        embeddingModel,
        {
          db: { fabFiles: fabFileRepository, fabFileChunks: fabFileChunkRepository },
          logger,
          commitFileStamp: fields =>
            fabFileRepository.updateVectorizeGeneration(fabFileId, vectorsPendingSince, fields),
        },
        {
          vectorized: true,
          vectorizedChunkCount,
          isVectorizing: false,
          embeddedChunkCount,
          embeddedCharCount,
          // Any earlier vectorize failure is resolved once every chunk is covered.
          error: null,
          vectorsPendingSince: null,
          vectorizeRepairAttempts: 0,
          vectorizeRepairAttemptedAt: null,
          vectorizeFailureCause: null,
          // The FILE-level label, which is exclusion authority for every retrieval reader, so only
          // this path - the one that knows which model it just embedded with - asks for it. The
          // backfill script deliberately does not; see stampChunkEmbeddingModel.
          stampFile: true,
        }
      );
      if (!stamped) {
        logger.log(`FabFile ${fabFileId} changed during vectorization, skipping completion`);
        return;
      }
    } else {
      // Guarded, not a plain update: sibling messages for this same file each recompute the
      // whole-file rollup, so one that finishes late holds a count measured before its peers
      // committed. Writing that stale rollup over a file another message already stamped
      // terminal would drag the stored count back below chunkCount, which isMemberIndexingInFlight
      // reads as forever-indexing and withholds a fully-vectorized file from retrieval.
      const advanced = await fabFileRepository.advanceVectorizeProgress(
        fabFileId,
        vectorizedChunkCount,
        { embeddedChunkCount, embeddedCharCount },
        vectorsPendingSince
      );
      if (!advanced) {
        logger.log(
          `FabFile ${fabFileId} partial rollup ${vectorizedChunkCount} is stale or the file is already settled, skipping write`
        );
      }
    }

    if (isFileVectorized) {
      // Non-fatal: a throw here must never reach the outer catch. This file is ALREADY
      // persisted vectorized:true above, so a deferred (non-final) retry would hit this
      // function's own idempotency early-return next attempt and skip straight past the
      // batch claim below - stranding the batch's vectorizedFiles forever instead of just
      // missing one UI push (a prior version of this bug: a human reviewer caught it).
      await sendToClient(userId, Resource.websocket.managementEndpoint, {
        action: 'update_file_chunk_vector_status',
        fabFileId,
        vectorizeStatus: 'complete',
      }).catch(err => logger.error(`Error notifying vectorize-complete for ${fabFileId}: ${err}`));

      // #2027: same non-fatal shape as the websocket push above - a failed or skipped Slack post
      // must never fail or retry vectorization, which already persisted vectorized:true. Claimed
      // BEFORE sending, unlike the websocket push above: a redelivered or concurrent completion
      // message for this file must post the "finished indexing" reply at most once, not every time.
      // Gated on sourceType up front: notifySlackIndexingComplete no-ops for non-Slack files anyway,
      // and sourceType/sourceMetadata/tags never change during vectorization, so existingFabFile
      // (fetched once, above) is used instead of the fabFile re-fetched for the chunkCount rollup.
      //
      // TRADEOFF, deliberate: claiming before sending makes this AT-MOST-ONCE, not
      // at-least-once - a successful claim followed by a failed send (network error, Slack
      // outage, the WebClient timeout above) is indistinguishable from a delivered notification
      // in `dispatchedNotifications`: no retry, no queryable owed-state, no repair short of
      // hand-editing that field. Chosen deliberately: a duplicate "now searchable" reply is a
      // worse user-facing failure than a silent miss, and the miss is logged (the inner catch
      // below) so it is at least observable. Claiming AFTER a successful send instead would trade
      // this for a WORSE failure mode: it would reopen the exact concurrent-redelivery double-post
      // this claim exists to prevent, since two concurrent invocations would both reach `sendMessage`
      // before either claims. Not applied for that reason.
      if (existingFabFile.sourceType === FabFileSourceType.SLACK) {
        try {
          const claimedSlackNotification = await fabFileRepository.claimIndexNotification(fabFileId, 'slack');
          if (claimedSlackNotification) {
            await notifySlackIndexingComplete(existingFabFile, logger).catch(err =>
              logger.error(`Error sending the Slack indexing-complete notification for ${fabFileId}: ${err}`)
            );
          }
        } catch (err) {
          logger.error(`Error claiming the Slack indexing-complete notification for ${fabFileId}: ${err}`);
        }
      }

      if (fabFile.batchId) await accountVectorizeCompletion(fabFile.batchId, fabFileId, userId, logger);
    }

    // update file error
    if (fabFile?.error?.startsWith('Knowledge in the workbench with the fileName')) {
      await fabFileRepository.update({ id: fabFileId, error: null });
    }
  } catch (err) {
    // On the FINAL vectorization attempt, increment the batch's failedFiles counter so
    // the batch can transition out of 'processing' state when all files are accounted for.
    // Use atomic mark-failed to prevent double-counting on SQS retries. An earlier, non-final
    // attempt just logs and rethrows (see the gate below) - it may still succeed on retry.
    const errorMessage = err instanceof Error ? err.message : String(err);
    // The stored message surfaces to the end user on the file. An embedding-auth failure carries
    // operator instructions (set OPENAI_API_KEY / OLLAMA_BASE_URL) that a user can neither see nor
    // act on, so persist user-safe copy instead. The advice differs by file kind: a turn-attached
    // file falls back to its raw content in chat (see processFabFilesServer / canCosineSearch), so
    // it is still usable there; a data-lake file (batchId set) is retrieved only by cosine search
    // over its chunks, so with no vectors it is simply unfindable until re-indexed. The full
    // operator detail still goes to the logs below. Other failures (e.g. oversized chunk) keep
    // their specific, user-actionable message. A refused second embedding space is the same shape:
    // its message names both models, which tells a user nothing they can act on, and re-indexing is
    // the one action that does resolve it.
    const isAuthFailure = isEmbeddingAuthError(err);
    const isEmbeddingSpaceConflict = isEmbeddingSpaceConflictError(err);
    const storedError = isFileEmbeddingLimitUnresolved(err)
      ? 'File indexing is temporarily unavailable. Re-index the file to try again.'
      : isEmbeddingSpaceConflict
        ? 'This file could not be finished indexing for semantic search because the embedding service changed while it was being indexed. Re-index the file to complete it.'
        : isAuthFailure
          ? existingFabFile.batchId
            ? 'This file could not be indexed for semantic search because the embedding service was unavailable. It will not be found by knowledge search until it is re-indexed.'
            : 'This file could not be indexed for semantic search because the embedding service was unavailable. You can still ask about it directly in chat.'
          : errorMessage;
    if (isAuthFailure) {
      logger.warn(`Vectorization failed for ${fabFileId} (embedding auth): ${errorMessage}`);
    }
    if (isEmbeddingSpaceConflict) {
      logger.warn(`Vectorization refused for ${fabFileId} (embedding space conflict): ${errorMessage}`);
    }

    // A non-retryable spend-gate denial (the lake gate, or the per-user file window, which
    // cannot clear before its window closes) is deterministic (a budget does not regrow, the
    // switch does not flip itself): retrying only re-reserves spend from the wider meters
    // and burns delivery attempts, so it skips the retry deferral and accounts immediately.
    // Insufficient credits, the free-tier daily cap and an AI-access refusal (a banned, suspended,
    // dispute-held, deletion-pending, moderated or review-held account) are likewise terminal: files an
    // account queued before an admin blocked it are still draining. Unrelated 403s still retry.
    const isTerminalVectorizeDenial =
      (err instanceof dataLakeService.EmbeddingSpendDeniedError && !err.retryable) ||
      err instanceof fileEmbeddingService.FileEmbeddingSpendDeniedError ||
      isTerminalCreditRefusal(err) ||
      isAiAccessRefusal(err);

    // Only account a failure into the batch/file state on the LAST SQS delivery attempt -
    // see deferFailureIfRetryable's doc comment for why an earlier attempt must leave
    // 'failed' status untouched.
    if (
      !isTerminalVectorizeDenial &&
      (await deferFailureIfRetryable(event, FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT, {
        fabFileId,
        batchId: existingFabFile.batchId,
        action: 'Vectorization',
        errorMessage,
        logger,
      }))
    ) {
      // A saturated rate window is expected back-pressure: hand the message back with a floored,
      // jittered delay instead of throwing, so it retries quietly (the warn above) rather than
      // paging, without spending the delivery budget any faster than a throw did. The final
      // attempt still falls through to the failure accounting below, so a file that never gets a
      // slot lands visibly failed, not stuck.
      if (err instanceof dataLakeService.EmbeddingSpendDeniedError && err.retryable) {
        return returnRecordForRedelivery(event, {
          delaySeconds: rateDenialRedeliveryDelaySeconds(err.retryAfterMs),
          jitterSeconds: RATE_DENIAL_JITTER_SECONDS,
          logger,
        });
      }
      throw err; // Re-throw so SQS retries
    }

    // Persist the failure and its batch accounting together so a repair can safely reverse both.
    const writeFailure = async () => {
      const isFirstFailure = await fabFileRepository.recordVectorizeFailure(
        fabFileId,
        classifyVectorizeFailure(err, err === providerFailure),
        storedError,
        existingFabFile.vectorsPendingSince ?? null
      );
      const batchId = existingFabFile.batchId;
      if (!isFirstFailure || !batchId) return { isFirstFailure, batch: null };

      await dataLakeBatchRepository.updateFileStatus(batchId, fabFileId, 'failed', storedError);
      const batch = await dataLakeBatchRepository.incrementCounters(batchId, {
        failedFiles: 1,
        processingFailedFiles: 1,
      });
      if (batch) await dataLakeBatchRepository.markFailureCounted(batchId, fabFileId, true);
      return { isFirstFailure, batch };
    };
    const { isFirstFailure, batch } = existingFabFile.batchId
      ? await withTransaction(writeFailure)
      : await writeFailure();
    // A Retry keeps the old error but clears the cause, so its failure is news to the client too.
    const failedRepair = existingFabFile.vectorizeRepairAttemptedAt && !existingFabFile.vectorizeFailureCause;
    if (isFirstFailure || failedRepair) {
      // Best-effort, mirrors the vectorize-complete push above: FilesSection's
      // update_file_chunk_vector_status subscriber needs this to reconcile a stuck row, and unlike
      // the data_lake_batch_progress push below this one applies to a non-batch (single-file
      // reprocess) failure too, so it fires regardless of batchId.
      await sendToClient(userId, Resource.websocket.managementEndpoint, {
        action: 'update_file_chunk_vector_status',
        fabFileId,
        vectorizeStatus: 'failed',
        failedMessage: storedError,
      }).catch(err => logger.error(`Error notifying vectorize failure for ${fabFileId}: ${err}`));
    }
    if (existingFabFile.batchId && isFirstFailure) {
      await finalizeBatchIfComplete(batch, logger);
      await sendToClient(userId, Resource.websocket.managementEndpoint, {
        action: 'data_lake_batch_progress',
        batchId: existingFabFile.batchId,
        failedFiles: batch?.failedFiles ?? 1,
        processingFailedFiles: batch?.processingFailedFiles ?? 1,
        status: completedBatchStatus(batch),
      }).catch(err => logger.error(`Error notifying batch failure for ${fabFileId}: ${err}`));
    }
    // A terminal denial is fully accounted above - consume the message instead of
    // rethrowing, so a deliberately stopped pipeline does not shovel messages into the
    // DLQ and page whoever flipped the switch.
    if (isTerminalVectorizeDenial) {
      logger.warn(`Vectorization denied by spend gate, credit balance, or AI access for ${fabFileId}: ${errorMessage}`);
      return;
    }
    throw err; // Re-throw so SQS marks the message failed
  }

  logger.log('====================================');
  logger.log('Completed fab file generate embeddings queue handler');
  logger.log('====================================');
});
