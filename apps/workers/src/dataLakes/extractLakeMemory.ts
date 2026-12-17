import {
  adminSettingsRepository,
  apiKeyRepository,
  dataLakeRepository,
  fabFileChunkRepository,
  fabFileRepository,
  memoryLedgerRepository,
  lakeMemorySourceCoverageRepository,
  userRepository,
} from '@bike4mind/database';
import {
  assertLakeMemoryFenceClear,
  isLakeMemoryFencedError,
  isTerminalCreditRefusal,
  LAKE_MEMORY_EXTRACTION_LEASE_MS,
  type IUserDocument,
} from '@bike4mind/common';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import { apiKeyService, dataLakeService } from '@bike4mind/services';
import { LakeMemoryExtractionService } from '@bike4mind/services/llm';
import type { CompletionMeter } from '@bike4mind/services/billing/completionMeter';
import { randomUUID } from 'node:crypto';
import { createLakeMemoryRefresher } from '@bike4mind/server-utils/memory/lakeMemoryRefresh';
import { lakeMemoryFingerprint, lakeMemoryScopeKey } from './lakeMemoryFingerprint';
import { getSettingsByNames } from '@bike4mind/utils';
import type { EvidenceTier } from '@bike4mind/memory';
import type { Logger } from '@bike4mind/observability';
import { createLedgerAppendSession } from '@bike4mind/server-utils/memory/mementoLedgerMirror';
import { createMementoEmbedder } from '@bike4mind/server-utils/memory/mementoEmbedder';
import { createCompletionMeter } from '@bike4mind/server-utils/billing/meterPlatformCompletion';

/**
 * Reserved curator-tag markers that promote a lake document's facts to the `human-reviewed` tier. A
 * tag matches when its (lowercased) name IS the marker or ends with `:<marker>` (so both a bare
 * `reviewed` tag and a namespaced `acme:status:reviewed` count). Everything else is `external-facing` -
 * a real, published fact, but one no human curator has vouched for.
 */
const CURATOR_REVIEWED_MARKERS = ['reviewed', 'authoritative'] as const;

/**
 * The evidence tier for a lake document's extracted facts, from its curator tags. Per-DOCUMENT (the
 * eval's tier-collapse was assigning one tier to a whole lake); beliefs inherit their source doc's
 * tier. Pure and total.
 */
export function evidenceTierForDoc(tagNames: string[]): EvidenceTier {
  const reviewed = tagNames.some(raw => {
    const name = raw.toLowerCase();
    return CURATOR_REVIEWED_MARKERS.some(marker => name === marker || name.endsWith(`:${marker}`));
  });
  return reviewed ? 'human-reviewed' : 'external-facing';
}

/** Cap the text sent to the extractor per document, so one huge file cannot dominate the LLM budget. */
const MAX_DOC_CHARS = 24_000;
/**
 * Bound on LIVE documents per run, sized to clear the internal eval corpus (47 docs). The cap applies
 * AFTER tombstones are filtered, so it bounds real work rather than tombstones. A lake larger than this
 * extracts its first slice and defers the rest to a CONTINUATION run: the run persists a keyset cursor
 * (the last doc it attempted) and the handler re-enqueues, so chained runs cover the whole lake instead
 * of the remainder being dropped.
 *
 * This cap is NOT by itself timeout-safe, and an earlier version of this comment claiming ~2-5s per
 * document was measured optimistically. A real preview run took **8.8s for a single document** - one
 * LLM extraction plus 12 facts, each costing an embed round trip and a ledger append whose profile read
 * grows as the run proceeds. At that rate 100 docs is ~15 minutes against a 10-minute Lambda
 * (infra/queues.ts). That measurement includes cold start and hit LAKE_FACTS_PER_DOC_MAX exactly, so it
 * is a high-side sample - but the honest reading is that the cap is an estimate that can be wrong in
 * the expensive direction.
 *
 * What actually keeps a run inside the Lambda is LAKE_EXTRACTION_DEADLINE_BUFFER_MS below. Treat this
 * number as "how much work we are willing to queue up", and the deadline as the thing that enforces it.
 */
const MAX_DOCS_PER_RUN = 100;
/**
 * Abort a run once this many documents have failed BACK-TO-BACK.
 *
 * One bad document must not abort the lake (see the per-document catch below), but an unbounded skip
 * turns a systemic downstream failure - an extractor 5xx, an expired credential, a chunk-store outage
 * - into a full-cost run that writes nothing and still records coverage for every document it walked
 * over. Consecutive, so an ordinary sprinkling of individually-bad documents never trips it.
 */
const MAX_CONSECUTIVE_DOC_FAILURES = 5;
const LAKE_EXTRACTION_DEADLINE_BUFFER_MS = 90_000;
const DEFAULT_RUN_BUDGET_MS = 9 * 60_000;
const CHUNK_PAGE_LIMIT = 1_000;
export async function extractLakeMemoryForBatch(
  params: { dataLakeId: string; restart?: boolean; getRemainingTimeInMillis?: () => number },
  logger: Logger
): Promise<{ docsProcessed: number; factsWritten: number; factsRefused: number; hasMore: boolean }> {
  const enteredAt = Date.now();
  const remainingMs = () => {
    const reported = params.getRemainingTimeInMillis?.();
    return typeof reported === 'number' && Number.isFinite(reported)
      ? reported
      : DEFAULT_RUN_BUDGET_MS - (Date.now() - enteredAt);
  };
  const empty = { docsProcessed: 0, factsWritten: 0, factsRefused: 0, hasMore: false };
  const initial = await dataLakeRepository.findById(params.dataLakeId);
  if (!initial?.createdByUserId || !initial.datalakeTag) return empty;
  // Read fresh: a retryable throw here lets the queue redeliver once the move has finished.
  assertLakeMemoryFenceClear(await dataLakeRepository.getLakeMemoryRehomeAt(initial.id));
  const claimedAt = new Date();
  if (
    !(await dataLakeRepository.claimLakeMemoryExtraction(
      initial.id,
      claimedAt,
      new Date(claimedAt.getTime() - LAKE_MEMORY_EXTRACTION_LEASE_MS)
    ))
  )
    return empty;

  try {
    const lake = await dataLakeRepository.findById(initial.id);
    if (!lake?.createdByUserId || !lake.datalakeTag) return empty;
    const ownerUserId = dataLakeService.lakeMemoryOwnerId(lake);
    const platformLake = dataLakeService.isPlatformLake(lake);
    const datalakeTag = lake.datalakeTag;
    const scopeKey = lakeMemoryScopeKey(lake);
    const sameScope = lake.lakeMemoryCoverageScopeKey === scopeKey;
    const generation =
      !params.restart && sameScope && lake.lakeMemoryCoverageGeneration
        ? lake.lakeMemoryCoverageGeneration
        : randomUUID();
    let cursor = !params.restart && sameScope && lake.lakeMemoryPassStartedAt ? (lake.lakeMemoryCursor ?? null) : null;
    const passStartedAt =
      !params.restart && sameScope && lake.lakeMemoryPassStartedAt ? lake.lakeMemoryPassStartedAt : claimedAt;
    if (!(passStartedAt instanceof Date) || !Number.isFinite(passStartedAt.getTime()) || passStartedAt > claimedAt) {
      throw new Error('Invalid lake memory pass timestamp');
    }
    const fenceAt = lake.lakeMemoryPurgedAt ?? null;
    let active = true;
    const save = async (nextCursor: string | null, pass: Date | null = passStartedAt) => {
      if (!active) return false;
      const fence = await dataLakeRepository.getLakeMemoryFence(lake.id);
      if (!fence.exists || (fence.purgedAt && fence.purgedAt.getTime() >= claimedAt.getTime())) {
        active = false;
        logger.warn('[lakeMemory] memory purged or lake removed; stopping extraction');
        return false;
      }
      const current = await dataLakeRepository.findById(lake.id);
      if (
        !current ||
        lakeMemoryScopeKey(current) !== scopeKey ||
        current.lakeMemoryEnabled === false ||
        (current.lakeMemoryPurgedAt && current.lakeMemoryPurgedAt.getTime() >= claimedAt.getTime())
      ) {
        active = false;
        return false;
      }
      active = await dataLakeRepository.setLakeMemoryProgressIfOwned(lake.id, claimedAt, fenceAt, {
        generation,
        scopeKey,
        passStartedAt: pass,
        cursor: nextCursor,
      });
      if (!active) logger.warn('[lakeMemory] lost extraction lease or purge fence');
      return active;
    };
    if (!(await save(cursor))) return empty;
    const sourceIsLive = async (id: string) => {
      const source = await fabFileRepository.findById(id);
      return (
        !!source &&
        !source.deletedAt &&
        !source.archivedAt &&
        dataLakeService.lakeMembershipSignals(lake, source).inLake
      );
    };
    const readInput = async (id: string) => {
      const source = await fabFileRepository.findById(id);
      if (
        !source ||
        source.deletedAt ||
        source.archivedAt ||
        !dataLakeService.lakeMembershipSignals(lake, source).inLake
      )
        return null;
      const chunks = await fabFileChunkRepository.findTextsByFabFileId(id, { limit: CHUNK_PAGE_LIMIT });
      if (
        source.isChunking ||
        (source.chunkCount && chunks.length < Math.min(source.chunkCount, CHUNK_PAGE_LIMIT)) ||
        (chunks.length === 0 && source.chunkCount !== 0 && !source.noExtractableTextAt)
      ) {
        throw new Error('Lake memory source text is not ready');
      }
      const text = chunks
        .map(chunk => chunk.text)
        .join('\n')
        .slice(0, MAX_DOC_CHARS);
      const title = source.fileName ?? id;
      const tier = evidenceTierForDoc((source.tags ?? []).map(tag => tag.name));
      return { text, title, tier, fingerprint: lakeMemoryFingerprint({ scopeKey, fabFileId: id, title, text, tier }) };
    };
    const refresh = createLakeMemoryRefresher({
      datalakeTag,
      ownerUserId,
      passStartedAt,
      claimedAt,
      remainingMs,
      ownsLease: () => save(cursor),
    });
    let dependencies:
      | Promise<{
          apiKeyTable: Awaited<ReturnType<typeof apiKeyService.getEffectiveLLMApiKeys>>;
          meter: CompletionMeter;
          embed: ReturnType<typeof createMementoEmbedder>;
          extractor: LakeMemoryExtractionService;
        }>
      | undefined;
    const getDependencies = () =>
      (dependencies ??= (async () => {
        const owner = (await userRepository.findById(ownerUserId)) as IUserDocument | null;
        if (!owner) throw new Error('Lake memory owner is missing');
        const apiKeyTable = await apiKeyService.getEffectiveLLMApiKeys(
          platformLake ? null : ownerUserId,
          { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames },
          { logger }
        );
        return {
          apiKeyTable,
          meter: createCompletionMeter(owner, logger, 'data lake memory extraction', {
            systemModel: true,
            ...(platformLake ? { recordOnly: { dataLakeId: lake.id } } : {}),
          }),
          embed: createMementoEmbedder(apiKeyTable, logger),
          extractor: new LakeMemoryExtractionService(logger),
        };
      })());
    let appendSession: ReturnType<typeof createLedgerAppendSession> | undefined;
    const page = await fabFileRepository.findLakeMemoryExtractionMembers(dataLakeService.lakeMembershipScope(lake), {
      after: cursor,
      limit: MAX_DOCS_PER_RUN + 1,
    });
    const docs = page.slice(0, MAX_DOCS_PER_RUN);
    let docsProcessed = 0;
    let factsWritten = 0;
    let factsRefused = 0;
    let blockedSources = 0;
    let failedSources = 0;
    let refreshedFacts = 0;
    let visited = 0;
    let docsAttempted = 0;
    let consecutiveFailures = 0;
    let stopped = false;
    let deadlineStopped = false;
    let lastVisited: string | null = cursor;
    for (const doc of docs) {
      if (remainingMs() < LAKE_EXTRACTION_DEADLINE_BUFFER_MS) {
        logger.warn('[lakeMemory] ran out of time; remaining sources deferred');
        deadlineStopped = true;
        stopped = true;
        break;
      }
      if (!(await save(cursor))) {
        stopped = true;
        break;
      }
      docsAttempted++;
      let token: string | undefined;
      let admitted = false;
      let settled = false;
      let effectsComplete = false;
      let admissionError: unknown;
      let completedSource = true;
      try {
        const input = await readInput(doc.fabFileId);
        if (!input) {
          await memoryLedgerRepository.markSourceShredded('lake', datalakeTag, ownerUserId, doc.fabFileId);
        } else {
          const previous = await lakeMemorySourceCoverageRepository.find(lake.id, doc.fabFileId);
          if (previous?.status === 'pending') {
            blockedSources++;
          } else if (
            previous?.status === 'covered' &&
            previous.generation === generation &&
            previous.fingerprint === input.fingerprint &&
            previous.ownerUserId === ownerUserId
          ) {
            const refreshed = await refresh(doc.fabFileId, {
              matchesInput: async () => (await readInput(doc.fabFileId))?.fingerprint === input.fingerprint,
              isLive: () => sourceIsLive(doc.fabFileId),
            });
            refreshedFacts += refreshed.refreshed;
            if (!refreshed.complete) {
              deadlineStopped = active;
              stopped = true;
              break;
            }
          } else {
            const receipt = await lakeMemorySourceCoverageRepository.claim(
              {
                dataLakeId: lake.id,
                fabFileId: doc.fabFileId,
                ownerUserId,
                datalakeTag,
                generation,
                fingerprint: input.fingerprint,
              },
              previous?.token ?? null
            );
            if (!receipt) {
              stopped = true;
              break;
            }
            token = receipt.token;
            if (!(await save(cursor)) || !(await sourceIsLive(doc.fabFileId))) {
              await lakeMemorySourceCoverageRepository.discard(lake.id, doc.fabFileId, token);
              stopped = true;
              break;
            }
            if (input.text.trim()) {
              const deps = await getDependencies();
              const meter: CompletionMeter = async (...args) => {
                try {
                  const ownsLake = await save(cursor);
                  const currentInput = ownsLake ? await readInput(doc.fabFileId) : null;
                  if (ownsLake && !currentInput)
                    await memoryLedgerRepository.markSourceShredded('lake', datalakeTag, ownerUserId, doc.fabFileId);
                  if (
                    !ownsLake ||
                    currentInput?.fingerprint !== input.fingerprint ||
                    !(await lakeMemorySourceCoverageRepository.owns(lake.id, doc.fabFileId, receipt.token))
                  ) {
                    await lakeMemorySourceCoverageRepository.discard(lake.id, doc.fabFileId, receipt.token);
                    throw new Error('Lake memory admission authority changed');
                  }
                  const reservation = await deps.meter(...args);
                  admitted = true;
                  return {
                    settle: async usage => {
                      const result = await reservation.settle(usage);
                      settled = true;
                      return result;
                    },
                    refund: async () => {
                      await reservation.refund();
                      settled = true;
                    },
                  };
                } catch (error) {
                  admissionError = error;
                  throw error;
                }
              };
              docsProcessed++;
              const facts = await deps.extractor.evaluate({
                apiKeyTable: deps.apiKeyTable,
                docTitle: input.title,
                docText: input.text,
                endUserId: ownerUserId,
                meter,
              });
              if (admissionError) throw admissionError;
              if (!facts || !settled) throw new Error('Lake memory extraction did not complete settlement');
              for (const { fact } of facts) {
                if (
                  !(await save(cursor)) ||
                  !(await lakeMemorySourceCoverageRepository.owns(lake.id, doc.fabFileId, token))
                ) {
                  stopped = true;
                  break;
                }
                appendSession ??= createLedgerAppendSession({
                  principal: { kind: 'lake', id: datalakeTag },
                  ownerUserId,
                  startedAt: claimedAt,
                });
                const embedding = await deps.embed(fact).catch(() => undefined);
                if (
                  !(await save(cursor)) ||
                  !(await lakeMemorySourceCoverageRepository.owns(lake.id, doc.fabFileId, token))
                ) {
                  stopped = true;
                  break;
                }
                if (!(await sourceIsLive(doc.fabFileId))) {
                  await memoryLedgerRepository.markSourceShredded('lake', datalakeTag, ownerUserId, doc.fabFileId);
                  stopped = true;
                  break;
                }
                const written = await (
                  await appendSession
                ).append({
                  summary: fact,
                  evidenceTier: input.tier,
                  sources: [doc.fabFileId],
                  embedding,
                });
                if (!written) {
                  await lakeMemorySourceCoverageRepository.discard(lake.id, doc.fabFileId, token);
                  logger.warn('[lakeMemory] the ledger refused a write; stopping extraction');
                  factsRefused++;
                  active = false;
                  stopped = true;
                  break;
                }
                if (
                  !(await sourceIsLive(doc.fabFileId)) ||
                  !(await lakeMemorySourceCoverageRepository.owns(lake.id, doc.fabFileId, token))
                ) {
                  await memoryLedgerRepository.markSourceShredded('lake', datalakeTag, ownerUserId, doc.fabFileId);
                  stopped = true;
                  break;
                }
                factsWritten++;
              }
              if (stopped) break;
            }
            effectsComplete = true;
            if (!(await save(cursor)) || !(await sourceIsLive(doc.fabFileId))) {
              stopped = true;
              break;
            }
            if (!(await lakeMemorySourceCoverageRepository.complete(lake.id, doc.fabFileId, token))) {
              stopped = true;
              break;
            }
          }
        }
        consecutiveFailures = 0;
      } catch (error) {
        failedSources++;
        completedSource = false;
        if (token && !effectsComplete && (!admitted || settled)) {
          await lakeMemorySourceCoverageRepository.fail(lake.id, doc.fabFileId, token);
        }
        logger.warn('[lakeMemory] source remains uncovered', { dataLakeId: lake.id, fabFileId: doc.fabFileId });
        if (isLakeMemoryFencedError(error)) throw error;
        if (isTerminalCreditRefusal(error) || (!platformLake && isAiAccessRefusal(error))) {
          logger.warn('[lakeMemory] lake owner is refused');
          stopped = true;
          break;
        }
        if (++consecutiveFailures >= MAX_CONSECUTIVE_DOC_FAILURES) {
          logger.error('[lakeMemory] sources failed back-to-back; deferring remaining work');
          stopped = true;
          break;
        }
      }
      if (completedSource) {
        if (!(await save(doc.fabFileId))) {
          stopped = true;
          break;
        }
        cursor = doc.fabFileId;
      }
      lastVisited = doc.fabFileId;
      visited++;
    }
    const more = visited < docs.length || page.length > docs.length;
    let hasMore = false;
    if (active && !stopped && !more) await save(null, null);
    else if (active && !stopped && visited > 0 && more && cursor === lastVisited) hasMore = await save(cursor);
    else if (active && deadlineStopped && (visited > 0 || refreshedFacts > 0) && cursor === lastVisited)
      hasMore = await save(cursor);
    logger.info('[lakeMemory] pass progress', {
      dataLakeId: lake.id,
      docsProcessed,
      factsWritten,
      factsRefused,
      blockedSources,
      failedSources,
      refreshedFacts,
      visited,
      docsAttempted,
      docsAvailableThisRun: docs.length,
      hasMore,
    });
    return { docsProcessed, factsWritten, factsRefused, hasMore };
  } finally {
    await dataLakeRepository
      .releaseLakeMemoryExtraction(initial.id, claimedAt)
      .catch(() => logger.warn('[lakeMemory] extraction lease release failed', { dataLakeId: initial.id }));
  }
}
