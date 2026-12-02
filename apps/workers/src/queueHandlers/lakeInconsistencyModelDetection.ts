import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import { createModelAdmission } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import { resolveRequestBillingOrgId } from '@bike4mind/server-utils/billing/resolveRequestBillingOrgId';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { createBoundedZeroCreditOperationalUsageStore } from '@bike4mind/database/zero-credit-operational-usage';
import { priceCompletionUsage, type CompletionMeter } from '@bike4mind/services/billing/completionMeter';
import type { Logger } from '@bike4mind/observability';
import { randomUUID } from 'node:crypto';
import { dataLakeService, apiKeyService, creditService, recordOperationalUsage } from '@bike4mind/services';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import {
  adminSettingsRepository,
  apiKeyRepository,
  dataLakeAccessGrantRepository,
  dataLakeFindingRepository,
  dataLakeRepository,
  fabFileChunkRepository,
  fabFileRepository,
  userRepository,
  spendFreezeRepository,
} from '@bike4mind/database';
import {
  isTerminalCreditRefusal,
  MODEL_INCONSISTENCY_RUN_LEASE_MS,
  type IDataLakeDocument,
  type IUserDocument,
} from '@bike4mind/common';
import { getSettingsByNames } from '@bike4mind/utils';
import { z, ZodError } from 'zod';

const LakeInconsistencyModelPayload = z.object({
  dataLakeId: z.string(),
  /** Caller correlation only; model keys and usage belong to the effective lake owner. */
  userId: z.string(),
});

/** Resolve the effective owner for model keys, provider attribution and usage recording. */
async function resolveSpendOwnerId(lake: IDataLakeDocument): Promise<string> {
  const grants = (await dataLakeAccessGrantRepository.listByLake(lake.id, { activeAsOf: new Date() })).map(g => ({
    principalType: g.principalType,
    principalId: g.principalId,
    role: g.role,
  }));
  return dataLakeService.resolveEffectiveOwnerIds(lake, grants)[0] ?? lake.createdByUserId;
}

/** Usage persistence stays within the detector's existing two-attempt batch budget. */
const USAGE_LOOKUP_TIMEOUT_MS = 1000;
const USAGE_WRITE_TIMEOUT_MS = 3000;

function createUsageOnlyCompletionMeter(user: IUserDocument, dataLakeId: string, logger: Logger): CompletionMeter {
  return async (modelInfo, _messages, _maxTokens, models) => {
    const admission = await createModelAdmission(user, models ?? [modelInfo], true);
    await admission.assert(modelInfo.id);
    await creditService.assertSpendNotFrozen(
      spendFreezeSubjectForRequest({ user }, resolveRequestBillingOrgId({ user }) ?? null),
      { db: { spendFreezes: spendFreezeRepository } }
    );
    return {
      refund: async () => {},
      async settle(usage) {
        try {
          const priced = priceCompletionUsage(modelInfo, usage);
          if (priced.inputTokens + priced.outputTokens + priced.cachedInputTokens + priced.cacheWriteTokens === 0)
            return 0;
          const store = createBoundedZeroCreditOperationalUsageStore({
            lookupTimeoutMS: USAGE_LOOKUP_TIMEOUT_MS,
            writeTimeoutMS: USAGE_WRITE_TIMEOUT_MS,
          });
          const organization = user.organizationId
            ? await store.findOrganizationById(String(user.organizationId))
            : undefined;
          if (organization === null) {
            logger.warn('[lakeInconsistencyModel] usage organization is missing; usage not recorded', { dataLakeId });
            return 0;
          }
          await recordOperationalUsage(
            {
              requestId: randomUUID(),
              user,
              organization,
              dataLakeId,
              feature: 'operations',
              source: 'system',
              bypassCreditBilling: true,
              provider: modelInfo.backend,
              model: modelInfo.id,
              ...priced,
            },
            { db: { adminSettings: adminSettingsRepository, usageEvents: store.usageEvents }, logger }
          );
        } catch (error) {
          logger.warn('[lakeInconsistencyModel] could not record model usage', error);
        }
        return 0;
      },
    };
  };
}

/**
 * Background model-driven contradiction detection for a data lake (#3057).
 *
 * Queued rather than run inline, which is the whole point of this handler: the pass makes up to
 * `ceil(MODEL_INCONSISTENCY_MEMBER_SAMPLE / MODEL_INCONSISTENCY_BATCH_SIZE)` sequential LLM calls,
 * each able to take the SmallLLMService timeout twice over, against a Next.js server Lambda capped at
 * 60 seconds (`infra/web.ts`). Inline, a normal-sized lake exhausted the request while every call it
 * had already made was billed and nothing was persisted - the caller got a 504, no findings, and one
 * of their three hourly attempts gone. Here the work gets a 10-minute budget, a DLQ, and a retry.
 *
 * DETECTION ONLY (#2242): findings are written for a human to judge. Nothing here gates, edits or
 * removes anything.
 */
export const dispatch = dispatchWithLogger(async (event, context, logger) => {
  try {
    const payload = LakeInconsistencyModelPayload.parse(JSON.parse(event.Records[0].body));
    logger.updateMetadata({
      handler: 'lakeInconsistencyModelDetection',
      dataLakeId: payload.dataLakeId,
      userId: payload.userId,
    });

    // Re-check the flag HERE, not only at enqueue time: this message can sit in the queue for the full
    // visibility window and across retries, so without this, turning the kill-switch off would still
    // let already-queued runs spend money. Deliberately NOT `.catch(() => false)` - a rejected lookup
    // is "we could not tell", and collapsing that into a definitive off would discard real work with
    // no retry and no DLQ over a transient Mongo blip. Letting it throw fails closed for THIS attempt
    // while leaving SQS to retry. Only a definitive `false` drops the message.
    const enabled = await adminSettingsRepository.getSettingsValue('EnableLakeModelInconsistencyDetection');
    if (!enabled) {
      logger.info('[lakeInconsistencyModel] detection is off platform-wide; dropping queued run', {
        dataLakeId: payload.dataLakeId,
      });
      return;
    }

    const lake = await dataLakeRepository.findById(payload.dataLakeId);
    if (!lake) {
      logger.info('[lakeInconsistencyModel] lake no longer exists; dropping queued run', {
        dataLakeId: payload.dataLakeId,
      });
      return;
    }

    // The real mutual exclusion, guarded in the query. The route's `isLeaseHeld` precondition is a
    // fast 409 for the human clicking twice; it cannot exclude a concurrent run, because two requests
    // can both read "no lease" before either enqueues. Losing the claim means another run is already
    // reading this lake, and a second one would pay the whole LLM bill again to find the same rows.
    const claimedAt = new Date();
    const won = await dataLakeRepository.claimModelInconsistencyRun(
      lake.id,
      claimedAt,
      new Date(claimedAt.getTime() - MODEL_INCONSISTENCY_RUN_LEASE_MS)
    );
    if (!won) {
      logger.info('[lakeInconsistencyModel] another run holds the lease; dropping this one', {
        dataLakeId: payload.dataLakeId,
      });
      return;
    }

    try {
      // The effective owner supplies attribution and keys even though this automatic pass never debits credits.
      const ownerUserId = await resolveSpendOwnerId(lake);
      const owner = (await userRepository.findById(ownerUserId)) as IUserDocument | null;
      if (!owner) {
        logger.warn('[lakeInconsistencyModel] lake owner not found; usage cannot be attributed, dropping run', {
          dataLakeId: lake.id,
        });
        return;
      }

      // Keys and provider identity keep the same effective owner as the usage receipt.
      const apiKeyTable = await apiKeyService.getEffectiveLLMApiKeys(
        ownerUserId,
        { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames },
        { logger }
      );

      const seenAt = new Date();
      const result = await dataLakeService.detectLakeInconsistenciesModel(lake, {
        db: {
          fabFiles: fabFileRepository,
          fabFileChunks: fabFileChunkRepository,
          dataLakeFindings: dataLakeFindingRepository,
        },
        apiKeyTable,
        endUserId: ownerUserId,
        meter: createUsageOnlyCompletionMeter(owner, lake.id, logger),
        // Persist each batch as it lands rather than once at the end, so a run killed part-way keeps
        // what it already paid for. The detector absorbs a throw here into `batchesUnpersisted`.
        onBatchFindings: findings =>
          dataLakeService
            .recordLakeFindings(
              lake.id,
              findings,
              { detector: dataLakeService.MODEL_INCONSISTENCY_DETECTOR, seenAt },
              { db: { dataLakeFindings: dataLakeFindingRepository }, logger }
            )
            .then(({ failed }) => {
              if (failed > 0) {
                logger.warn('[lakeInconsistencyModel] batch findings partially recorded', {
                  dataLakeId: lake.id,
                  failed,
                  total: findings.length,
                });
              }
            }),
        // Real Lambda clock so the between-batch budget accounts for cold start and time already
        // spent. Optional-chained like lakeMemoryExtraction's: a Context shim without the method must
        // degrade to "no deadline", not to a TypeError mid-run.
        getRemainingTimeInMillis: () => context?.getRemainingTimeInMillis?.() ?? Number.MAX_SAFE_INTEGER,
        logger,
      });

      logger.info('[lakeInconsistencyModel] run complete', {
        dataLakeId: lake.id,
        findings: result.findings.length,
        memberCount: result.memberCount,
        batchesRun: result.batchesRun,
        batchesFailed: result.batchesFailed,
        batchesUnpersisted: result.batchesUnpersisted,
        subjectsDropped: result.subjectsDropped,
        dismissedSuppressed: result.dismissedSuppressed,
        subjectsMerged: result.subjectsMerged,
        deadlineReached: result.deadlineReached,
        truncated: result.truncated,
      });
    } catch (err) {
      // An accounting failure must not replay provider calls already completed by this run.
      if (err instanceof dataLakeService.ContradictionSettlementError) {
        logger.error('[lakeInconsistencyModel] could not finalize model call accounting; stopping run', {
          dataLakeId: lake.id,
          cause: err.cause,
        });
        return;
      }
      throw err;
    } finally {
      // Always release, including when the run throws: the compare-and-clear inside makes this safe
      // against a stale takeover, and skipping it would leave the lake unable to re-run for the full
      // lease window over a failure SQS is about to retry anyway.
      await dataLakeRepository.releaseModelInconsistencyRun(lake.id, claimedAt).catch(err => {
        logger.warn(
          `[lakeInconsistencyModel] could not release the run lease; it expires on its own in ` +
            `${MODEL_INCONSISTENCY_RUN_LEASE_MS}ms: ${err instanceof Error ? err.message : String(err)}`,
          { dataLakeId: lake.id }
        );
      });
    }
  } catch (err) {
    // A terminal access refusal is unchanged by retrying the queued run.
    if (isTerminalCreditRefusal(err) || isAiAccessRefusal(err)) {
      logger.warn(`[lakeInconsistencyModel] lake owner refused; stopping run: ${(err as Error).message}`);
      return;
    }
    // Permanently-invalid message (malformed payload) - retrying cannot fix it.
    if (err instanceof ZodError || err instanceof SyntaxError) {
      logger.warn(`Skipping lake model inconsistency message: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    throw err; // DB/network/LLM - let SQS retry, then DLQ.
  }
});
