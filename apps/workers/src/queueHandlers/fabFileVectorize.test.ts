vi.mock('@bike4mind/utils/embeddingProviders', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/embeddingProviders')>()),
  buildEmbeddingRegistry: vi.fn(() => ({})),
  embeddingBackendForModel: vi.fn(() => 'openai'),
  resolveEmbeddingCredentials: vi.fn(() => ({ config: {}, missing: null })),
  resolveEmbeddingWithKeylessFallback: h.resolveEmbeddingWithKeylessFallback,

  bindEmbeddingModel: (_registry: unknown, model: string) => ({
    model,
    maxInputTokens: 1000,
    embed: async (inputs: readonly string[]) => ({ vectors: await Promise.all(inputs.map(text => h.getVector(text))) }),
  }),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import {
  ACCOUNT_BANNED_MESSAGE,
  ACCOUNT_DISPUTE_PENDING_MESSAGE,
  ACCOUNT_SUSPENDED_MESSAGE,
  AI_ACCESS_DELETION_PENDING_MESSAGE,
  AI_ACCESS_PENDING_REVIEW_MESSAGE,
  AI_ACCESS_REVOKED_MESSAGE,
} from '@bike4mind/services/userService/accountState';

// Mirror of fabFileChunk.test.ts, scoped to the batchId log-metadata attach. We drive the raw
// handler with a fully-vectorized FabFile so it hits the idempotency early-return right after the
// updateMetadata call - no embedding path is exercised.
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => fn,
  // Declared, not spread from the real module: this mock exists to keep `utils`' import-time
  // Config/DB wiring out of the test. Any NEW export the handler starts importing has to be added
  // here too, or it arrives as undefined and the handler misbehaves silently.
  MARK_PAUSED_MAX_ATTEMPTS: 3,
  MARK_PAUSED_RETRY_DELAY_MS: 0, // 0 so the backoff does not add real delay to the suite
}));

const h = vi.hoisted(() => ({
  findAccessibleById: vi.fn(),
  writeFirstFailure: vi.fn(),
  recordVectorizeFailure: vi.fn<(fileId: string, cause: string) => void>(),
  getVector: vi.fn(),
  getVectors: vi.fn(),
  getEmbedding: vi.fn(),
  updateFileStatus: vi.fn(),
  incrementCounter: vi.fn(async () => ({ failedFiles: 1, processingFailedFiles: 1 })),
  incrementCounters: vi.fn(async () => ({ failedFiles: 1, processingFailedFiles: 1 })),
  markFailureCounted: vi.fn(async () => undefined),
  claimFileStatus: vi.fn(),
  deferFailureIfRetryable: vi.fn(),
  returnRecordForRedelivery: vi.fn(async () => ({ batchItemFailures: [{ itemIdentifier: 'm1' }] })),
  fabFileUpdate: vi.fn(),
  advanceVectorizeProgress: vi.fn(async () => true),
  computeChunkVectorRollup: vi.fn(async () => ({ terminalChunkCount: 0, embeddedChunkCount: 0, embeddedCharCount: 0 })),
  chunkUpdate: vi.fn(),
  // Empty = nothing embedded yet, the normal first-message case. The space-conflict tests override
  // it to put the file in a space the message's resolved model is not in.
  distinctEmbeddingModelsByFabFileId: vi.fn(async () => [] as string[]),
  // false = no file on the deployment is in the requested model's space, i.e. a keyless stage.
  hasVectorizedFileInEmbeddingSpace: vi.fn(async () => false),
  getAtlasIndexForModel: vi.fn(() => ({ name: 'idx', numDimensions: 3 })),
  // Echoes the requested model, matching the real helper's no-fallback path. The keyless-arm
  // test overrides this to return a different `model` and asserts the stamp follows.
  resolveEmbeddingWithKeylessFallback: vi.fn((model: string) => ({ config: {}, missing: null, model })),
  stampChunkEmbeddingModel: vi.fn(async () => true),
  indexChunks: vi.fn(),
  confirmRetrievalIndexed: vi.fn(async () => undefined),
  clearRetrievalIndexConfirmed: vi.fn(async () => undefined),
  selfHostOpenSearchEnabled: vi.fn(() => false),
  enforceEmbeddingSpendGate: vi.fn(async () => ({
    owner: { type: 'user', id: 'owner-1' } as { type: string; id: string } | undefined,
  })),
  releaseOwnerEmbeddingSpend: vi.fn(async () => undefined),
  fileWindowRelease: vi.fn(async () => undefined),
  enforceFileEmbeddingSpendWindow: vi.fn(),
  assertFileEmbeddingNotPaused: vi.fn(async () => undefined),
  FileEmbeddingSpendDeniedError: class FileEmbeddingSpendDeniedError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'FileEmbeddingSpendDeniedError';
    }
  },
  // Mirrors the real resolver's rule closely enough for the handler's branch: batch uploads and
  // tag-joined members are both lake work, everything else is not. Its own decision table is
  // pinned in resolveIngestSpendScope.test.ts.
  resolveIngestSpendScope: vi.fn(async (file: { batchId?: string }) =>
    file.batchId ? { batchId: file.batchId, dataLakeId: 'lake-1' } : null
  ),
  batchFindById: vi.fn(async () => ({ id: 'batch-1', dataLakeId: 'lake-1' })),
  batchReleaseSpend: vi.fn(async () => true),
  lakeReleaseSpend: vi.fn(async () => true),
  getSettingsValue: vi.fn(),
  organizationFindById: vi.fn(async () => null),
  recordOperationalUsage: vi.fn(async () => undefined),
  isOperationalBillingEnabled: vi.fn(async () => false),
  reserveRequestCredits: vi.fn(),
  reservationRefund: vi.fn(async () => undefined),
  reservationSettle: vi.fn(async () => 1),
  spendNotifier: vi.fn(async () => undefined),
  notifySlackIndexingComplete: vi.fn(async () => undefined),
  claimIndexNotification: vi.fn(async () => true),
  assertSpendNotFrozen: vi.fn(async () => undefined),
}));

vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue: h.getSettingsValue },
  apiKeyRepository: {},
  dataLakeBatchRepository: {
    updateFileStatus: h.updateFileStatus,
    incrementCounter: h.incrementCounter,
    incrementCounters: h.incrementCounters,
    claimFileStatus: h.claimFileStatus,
    markFailureCounted: h.markFailureCounted,
    reopenFinalizedWithErrors: vi.fn(async () => null),
    revertFileFailure: vi.fn(async () => null),
    findById: h.batchFindById,
    releaseEmbeddingSpend: h.batchReleaseSpend,
  },
  // dataLakeRepository/scopedSettingsRepository also feed the convergence kill switch (#1676),
  // built eagerly on every message.
  dataLakeRepository: { releaseEmbeddingSpend: h.lakeReleaseSpend, findById: vi.fn() },
  scopedSettingsRepository: { findOverrides: vi.fn() },
  spendFreezeRepository: {},
  cacheRepository: {},
  embeddingCacheRepository: {},
  fabFileChunkRepository: {
    findById: vi.fn(),
    computeChunkVectorRollup: h.computeChunkVectorRollup,
    distinctEmbeddingModelsByFabFileId: h.distinctEmbeddingModelsByFabFileId,
    update: h.chunkUpdate,
    confirmRetrievalIndexed: h.confirmRetrievalIndexed,
    clearRetrievalIndexConfirmed: h.clearRetrievalIndexConfirmed,
  },
  fabFileRepository: {
    shareable: { findAccessibleById: h.findAccessibleById },
    recordVectorizeFailure: (fileId: string, cause: string, error: string) => {
      h.recordVectorizeFailure(fileId, cause);
      return h.writeFirstFailure(fileId, error);
    },
    update: h.fabFileUpdate,
    advanceVectorizeProgress: h.advanceVectorizeProgress,
    claimIndexNotification: h.claimIndexNotification,
    hasVectorizedFileInEmbeddingSpace: h.hasVectorizedFileInEmbeddingSpace,
  },
  organizationRepository: { findById: h.organizationFindById },
  usageEventRepository: {},
  User: { findById: vi.fn(async () => ({ id: 'u1' })) },
  withTransaction: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('@bike4mind/server-utils/managers/fabFileManager', () => ({
  getVector: h.getVector,
  getVectors: h.getVectors,
}));
vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: vi.fn(async () => ({})) },
  embeddingCacheService: { getEmbedding: h.getEmbedding, setEmbedding: vi.fn().mockResolvedValue(undefined) },
  fabFilesService: { stampChunkEmbeddingModel: h.stampChunkEmbeddingModel },
  recordOperationalUsage: h.recordOperationalUsage,
  isOperationalBillingEnabled: h.isOperationalBillingEnabled,
  dataLakeService: {
    enforceEmbeddingSpendGate: h.enforceEmbeddingSpendGate,
    releaseOwnerEmbeddingSpend: h.releaseOwnerEmbeddingSpend,
    resolveIngestSpendScope: h.resolveIngestSpendScope,
    // Mirror the real class's retryable flag so the handler's terminal-denial branch classifies correctly.
    EmbeddingSpendDeniedError: class EmbeddingSpendDeniedError extends Error {
      retryable: boolean;
      retryAfterMs?: number;
      constructor(reason: string, options?: { retryable?: boolean; retryAfterMs?: number }) {
        super(reason);
        this.name = 'EmbeddingSpendDeniedError';
        this.retryable = options?.retryable ?? false;
        this.retryAfterMs = options?.retryAfterMs;
      }
    },
  },
  fileEmbeddingService: {
    enforceFileEmbeddingSpendWindow: h.enforceFileEmbeddingSpendWindow,
    FileEmbeddingSpendDeniedError: h.FileEmbeddingSpendDeniedError,
    assertFileEmbeddingNotPaused: h.assertFileEmbeddingNotPaused,
    FileEmbeddingLimitResolutionError: class FileEmbeddingLimitResolutionError extends Error {},
  },
  scopedSettingsService: { resolveScopedSetting: vi.fn(), scopeForLake: vi.fn() },
  spendFreezeService: { assertSpendNotFrozen: h.assertSpendNotFrozen },
}));
vi.mock('@bike4mind/server-utils/billing/reserveRequestCredits', () => ({
  reserveRequestCredits: h.reserveRequestCredits,
}));
const activePlanResolver = vi.hoisted(() => ({ hasActivePlan: vi.fn() }));
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({ activePlanResolver }));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeBatchProgress', () => ({
  finalizeBatchIfComplete: vi.fn(),
  completedBatchStatus: vi.fn(),
  deferFailureIfRetryable: (...a: unknown[]) => h.deferFailureIfRetryable(...a),
}));
vi.mock('@bike4mind/server-utils/utils/sqsRedelivery', () => ({
  returnRecordForRedelivery: (...a: unknown[]) => h.returnRecordForRedelivery(...a),
}));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: vi.fn(async () => undefined) }));
// #2027: its own dedicated unit tests (notifySlackIndexingComplete.test.ts) cover the resolution
// chain and every skip case - mocked here so this suite doesn't have to exercise the real thing.
vi.mock('@workers/queueHandlers/notifySlackIndexingComplete', () => ({
  notifySlackIndexingComplete: (...a: unknown[]) => h.notifySlackIndexingComplete(...a),
}));
vi.mock('@workers/utils/dataLakeSpendNotifier', () => ({ makeDataLakeSpendNotifier: () => h.spendNotifier }));
vi.mock('@bike4mind/utils', () => ({ getSettingsByNames: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/errors', async () => ({
  NotFoundError: class NotFoundError extends Error {},
  ForbiddenError: (await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common')).ForbiddenError,
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: h.organizationFindById, findMembershipOrgIds: async () => ['org-1'] },
}));
// Module-load zod schemas used by VectorizePayload.
vi.mock('@bike4mind/common', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
  return {
    SupportedEmbeddingModelSchema: z.string(),
    getEmbeddingModelCost: vi.fn(() => 0.0001),
    getQuestErrorCode: actual.getQuestErrorCode,
    CreditHolderType: actual.CreditHolderType,
    ModelBackend: actual.ModelBackend,
    isTerminalCreditRefusal: actual.isTerminalCreditRefusal,
    usdToCredits: actual.usdToCredits,
    // Pinned: settlement rounding is a coin flip.
    usdToCreditsStochastic: vi.fn(() => 1),
    // Real enum, not a stub: the sourceType gate around the Slack notification claim compares
    // against this directly, so a fake value here would make every test pass for the wrong reason.
    FabFileSourceType: actual.FabFileSourceType,
    // Pulled from the real module rather than retyped, for the provenance vocabulary the handler
    // imports straight from common:
    // the payload schema's fail-soft `origin` and the halt rule are exactly what the kill-switch
    // tests below exercise, so a stub here would make them assert against themselves.
    WORK_ORIGINS: actual.WORK_ORIGINS,
    WorkOriginSchema: actual.WorkOriginSchema,
    CONVERGENCE_ORIGIN: actual.CONVERGENCE_ORIGIN,
    provenancePayloadShape: actual.provenancePayloadShape,
    shouldHaltConvergence: actual.shouldHaltConvergence,
  };
});
vi.mock('@bike4mind/fab-pipeline', () => ({
  ChunkSchema: z.object({}).passthrough(),
  EmbeddingAuthError: class extends Error {
    constructor(
      readonly provider: string,
      message: string
    ) {
      super(message);
      this.name = 'EmbeddingAuthError';
    }
  },
  // Mirror the real name-based guard so any test that reaches the failure branch classifies correctly.
  isEmbeddingAuthError: (e: unknown) => e instanceof Error && e.name === 'EmbeddingAuthError',
  // Same mirroring for the space-conflict pair. Only `name` and the operator-detail message matter
  // to the handler; the real class's exact copy is pinned in EmbeddingErrors.test.ts.
  EmbeddingSpaceConflictError: class extends Error {
    constructor(attemptedModel: string, existingModels: readonly string[]) {
      super(
        `Refusing to embed with ${attemptedModel}: this file already holds vectors in ${existingModels.join(', ')}.`
      );
      this.name = 'EmbeddingSpaceConflictError';
    }
  },
  isEmbeddingSpaceConflictError: (e: unknown) => e instanceof Error && e.name === 'EmbeddingSpaceConflictError',
  getAtlasIndexForModel: h.getAtlasIndexForModel,
  FabFileChunkSearchIndex: { indexChunks: h.indexChunks },
}));
vi.mock('@bike4mind/db-core', () => ({ selfHostOpenSearchEnabled: h.selfHostOpenSearchEnabled }));
vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => new Proxy({}, { get: () => 'mock' }) }) }));

const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), updateMetadata: vi.fn() } as never;

import { fabFileChunkRepository, User } from '@bike4mind/database';
import { FabFileSourceType } from '@bike4mind/common';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import {
  FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT,
  FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC,
  FAB_FILE_VECTORIZE_VISIBILITY_TIMEOUT_SEC,
} from '@bike4mind/server-utils/utils/sqsDelivery';
import { embeddingBackendForModel } from '@bike4mind/utils/embeddingProviders';
import { dispatch, rateDenialRedeliveryDelaySeconds } from './fabFileVectorize';

const makeEvent = (body: Record<string, unknown>) => ({ Records: [{ body: JSON.stringify(body) }] }) as never;
// Fully-vectorized file -> idempotency early-return right after the batchId metadata attach.
const vectorizedFile = (batchId?: string) => ({
  id: 'ff1',
  batchId,
  vectorized: true,
  chunkCount: 1,
  vectorizedChunkCount: 1,
});
const payload = { userId: 'u1', fabFileId: 'ff1', embeddingModel: 'text-embedding-3-small', chunkIds: ['c1'] };

describe('fabFileVectorize handler - batchId log metadata', () => {
  beforeEach(() => vi.clearAllMocks());

  it('attaches batchId to log metadata for a data-lake file', async () => {
    h.findAccessibleById.mockResolvedValue(vectorizedFile('batch-1'));
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(mockLogger.updateMetadata).toHaveBeenCalledWith({ batchId: 'batch-1' });
  });

  it('omits batchId when the file has no batch', async () => {
    h.findAccessibleById.mockResolvedValue(vectorizedFile(undefined));
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(mockLogger.updateMetadata).not.toHaveBeenCalledWith({ batchId: 'batch-1' });
  });
});

describe('fabFileVectorize handler - convergence kill switch (#1676)', () => {
  // A partially-vectorized file passes the already-vectorized idempotency guard and reaches the
  // halt check that sits just after it.
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });
  const convergencePayload = { ...payload, origin: 'convergence' as const };

  beforeEach(() => {
    vi.clearAllMocks();
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.fabFileUpdate.mockResolvedValue(undefined); // the flag-write is retried, then throws (see below)
  });

  it('flags the file and skips embedding when a convergence message hits the paused switch', async () => {
    h.getSettingsValue.mockResolvedValue(true); // PauseLakeConvergence on (global read)

    await dispatch(makeEvent(convergencePayload), {} as never, mockLogger);

    expect(h.fabFileUpdate).toHaveBeenCalledTimes(1);
    expect(h.fabFileUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'ff1',
      chunkStallReason: 'vectorizePaused',
      isVectorizing: false,
    });
    // Embedding is gated: neither the chunk load nor the provider call runs.
    expect(fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
    expect(h.getVector).not.toHaveBeenCalled();
  });

  it('never halts user work even when the switch is on, and does not flag the file', async () => {
    h.getSettingsValue.mockResolvedValue(true);
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue(null); // no chunks -> early return

    await dispatch(makeEvent(payload), {} as never, mockLogger); // payload has no origin -> user

    // User work short-circuits before any settings read; the file is never flagged paused.
    expect(h.getSettingsValue).not.toHaveBeenCalled();
    expect(h.fabFileUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ chunkStallReason: 'vectorizePaused' }));
  });

  // The marker is what makes an abandoned chunked-but-unvectorized file ENUMERABLE - the rebuild
  // door selects on it - so losing the write and acking anyway leaves a file that reports as "still
  // indexing" forever with no repair offered. QA measured this arm as the dominant one (~33 to 1
  // against the chunk arm), so it is the one most worth making durable.
  it('retries the flag-write and acks once it succeeds', async () => {
    h.getSettingsValue.mockResolvedValue(true);
    h.fabFileUpdate.mockRejectedValueOnce(new Error('pool timeout')).mockResolvedValueOnce(undefined);

    await expect(dispatch(makeEvent(convergencePayload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.fabFileUpdate).toHaveBeenCalledTimes(2);
  });

  // fabFileVectorizeQueue sets `dlq: { retry: 3 }` with a 6-minute visibility timeout and its DLQ is
  // in DLQ_DESCRIPTORS + dlqRegistry, so this cannot spin - it retries at most three times, then
  // alarms and is replayable. A redelivery is idempotent: nothing destructive has run, and the
  // already-vectorized guard upstream means a resumed file is never re-embedded.
  it('fails the delivery when the flag-write keeps failing, rather than stranding it unenumerable', async () => {
    h.getSettingsValue.mockResolvedValue(true);
    h.fabFileUpdate.mockRejectedValue(new Error('mongo down'));

    await expect(dispatch(makeEvent(convergencePayload), {} as never, mockLogger)).rejects.toThrow('mongo down');
    // Still no embedding work, which is what makes the redelivery safe.
    expect(h.getVector).not.toHaveBeenCalled();
  });

  it('lets convergence work proceed when the switch is off', async () => {
    h.getSettingsValue.mockResolvedValue(false);
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue(null); // no valid chunks -> early return after the halt gate

    await dispatch(makeEvent(convergencePayload), {} as never, mockLogger);

    expect(h.fabFileUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ chunkStallReason: 'vectorizePaused' }));
    // Passed the gate and reached chunk loading.
    expect(fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - stored error copy on vectorization failure', () => {
  // A partially-vectorized file skips the idempotency early-return and drives the embedding path.
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });
  const authError = () => Object.assign(new Error('OPENAI_API_KEY is not set'), { name: 'EmbeddingAuthError' });

  beforeEach(() => {
    vi.clearAllMocks();
    // One valid, embeddable chunk, always a cache miss, so the run reaches the getVector call.
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.writeFirstFailure.mockResolvedValue(true);
  });

  it('keeps single cache misses on the safe embedding path', async () => {
    const text = 'hello '.repeat(9000);
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text,
      tokenCount: 5,
    });
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.getVector).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), text);
  });

  it('embeds many non-OpenAI cache misses in one batched provider call, in chunk order', async () => {
    const chunkIds = Array.from({ length: 40 }, (_, i) => `c${i}`);
    h.findAccessibleById.mockResolvedValue({ ...unvectorizedFile(undefined), chunkCount: chunkIds.length });
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => ({
      id,
      text: `text ${id}`,
      tokenCount: 5,
    }));
    h.getVectors.mockImplementation(async (_bound: unknown, texts: readonly string[]) =>
      texts.map(() => [0.1, 0.2, 0.3])
    );
    vi.mocked(embeddingBackendForModel).mockReturnValue('voyage' as never);
    try {
      await dispatch(makeEvent({ ...payload, chunkIds }), {} as never, mockLogger);
    } finally {
      vi.mocked(embeddingBackendForModel).mockReturnValue('openai' as never);
    }

    expect(h.getVectors).toHaveBeenCalledTimes(1);
    expect(h.getVectors).toHaveBeenCalledWith(
      expect.objectContaining({ model: expect.any(String) }),
      chunkIds.map(id => `text ${id}`)
    );
    expect(h.getVector).not.toHaveBeenCalled();
  });

  it('persists user-safe copy for a turn-attached file on an embedding-auth failure', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getVector.mockRejectedValue(authError());

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.writeFirstFailure).toHaveBeenCalledWith(
      'ff1',
      'This file could not be indexed for semantic search because the embedding service was unavailable. You can still ask about it directly in chat.'
    );
  });

  it('persists re-index copy for a data-lake file on an embedding-auth failure', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValue(authError());

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.writeFirstFailure).toHaveBeenCalledWith(
      'ff1',
      'This file could not be indexed for semantic search because the embedding service was unavailable. It will not be found by knowledge search until it is re-indexed.'
    );
  });

  it('passes the raw provider message through unchanged for a non-auth failure', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getVector.mockRejectedValue(new Error('rate limit exceeded'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', 'rate limit exceeded');
  });

  it('turn-attached file (no batchId) also only persists its error when not deferred', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getVector.mockRejectedValue(new Error('rate limit exceeded'));

    h.deferFailureIfRetryable.mockResolvedValue(true);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();
    expect(h.writeFirstFailure).not.toHaveBeenCalled();

    h.deferFailureIfRetryable.mockResolvedValue(false);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', 'rate limit exceeded');
  });

  // #2027 review: the "no Slack message on a failed vectorize" choice is correctly in the code
  // (the notify call sits only in the isFileVectorized success branch), but nothing pinned it with
  // a test - a future refactor could move the call above the success gate without any test
  // noticing. A Slack-origin fixture, not just any failure, is the point: this must fail because
  // the branch was never reached, not because sourceType happened to skip it anyway.
  it('never claims or sends the Slack notification when vectorization fails, even for a Slack-origin file', async () => {
    h.findAccessibleById.mockResolvedValue({ ...unvectorizedFile('batch-1'), sourceType: FabFileSourceType.SLACK });
    h.getVector.mockRejectedValue(new Error('rate limit exceeded'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.claimIndexNotification).not.toHaveBeenCalled();
    expect(h.notifySlackIndexingComplete).not.toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - file deleted mid-run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
  });

  it('skips quietly instead of throwing when the file disappears before finalization', async () => {
    h.findAccessibleById
      .mockResolvedValueOnce({ id: 'ff1', vectorized: false, chunkCount: 1, vectorizedChunkCount: 0 })
      .mockResolvedValue(null);
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.writeFirstFailure).not.toHaveBeenCalled();
    expect((mockLogger as { error: ReturnType<typeof vi.fn> }).error).not.toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - spend gate', () => {
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });
  // Same shape the mocked services module produces - the handler classifies via instanceof.
  const denial = async (reason: string, retryable: boolean) => {
    const { dataLakeService } = await import('@bike4mind/services');
    return new dataLakeService.EmbeddingSpendDeniedError(reason, { retryable });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null); // cache miss -> the gate is in play
    h.writeFirstFailure.mockResolvedValue(true);
    // clearAllMocks resets calls but not replaced implementations - re-grant so a
    // denial mocked in one test can never leak into later describes.
    h.enforceEmbeddingSpendGate.mockResolvedValue({ owner: { type: 'user', id: 'owner-1' } });
    h.resolveIngestSpendScope.mockImplementation(async (file: { batchId?: string }) =>
      file.batchId ? { batchId: file.batchId, dataLakeId: 'lake-1' } : null
    );
  });

  it('runs the gate for a data-lake file before any provider call, metering its tokens', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.enforceEmbeddingSpendGate).toHaveBeenCalledWith(
      expect.objectContaining({ batchId: 'batch-1', dataLakeId: 'lake-1', estimatedTokens: 5 })
    );
  });

  it('runs the gate for a tag-joined lake member that carries NO batchId', async () => {
    // The population a bulk rebuild is largest for: membership is by tag, so batchId is absent and
    // the pre-#1743 gate skipped these files entirely - unthrottled and unmetered.
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.resolveIngestSpendScope.mockResolvedValue({ dataLakeId: 'lake-9' });
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.enforceEmbeddingSpendGate).toHaveBeenCalledWith(
      expect.objectContaining({ batchId: undefined, dataLakeId: 'lake-9', estimatedTokens: 5 })
    );
  });

  it('skips the gate entirely for a file that belongs to no lake', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.enforceEmbeddingSpendGate).not.toHaveBeenCalled();
  });

  it('wires the spend notifier into the gate call', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.enforceEmbeddingSpendGate).toHaveBeenCalledWith(expect.objectContaining({ notify: h.spendNotifier }));
  });

  it('a terminal denial accounts the failure immediately and CONSUMES the message', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.enforceEmbeddingSpendGate.mockRejectedValueOnce(await denial('budget exhausted', false));

    // Resolves (no rethrow): the message must not ride SQS retries into the DLQ.
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', expect.stringContaining('budget exhausted'));
    expect(h.getVector).not.toHaveBeenCalled();
  });

  it('releases the reservation from the run, lake and owner meters when the provider call fails', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValueOnce(new Error('openai 500'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('openai 500');

    // getEmbeddingModelCost is mocked to 0.0001 USD -> ceil(100) microUSD for the message.
    expect(h.batchReleaseSpend).toHaveBeenCalledWith('batch-1', 100);
    expect(h.lakeReleaseSpend).toHaveBeenCalledWith('lake-1', 100);
    expect(h.releaseOwnerEmbeddingSpend).toHaveBeenCalledWith(
      expect.objectContaining({ owner: { type: 'user', id: 'owner-1' }, estimatedMicroUsd: 100 })
    );
  });

  it('does NOT release when embeddings succeeded and a later step fails (money truly spent)', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.chunkUpdate.mockRejectedValueOnce(new Error('mongo write failed'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.batchReleaseSpend).not.toHaveBeenCalled();
    expect(h.lakeReleaseSpend).not.toHaveBeenCalled();
    expect(h.releaseOwnerEmbeddingSpend).not.toHaveBeenCalled();
  });

  it('a release failure is logged, never masks the provider error', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValueOnce(new Error('openai 500'));
    h.batchReleaseSpend.mockRejectedValueOnce(new Error('mongo down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('openai 500');
  });

  it('still releases the owner window when the run release throws', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValueOnce(new Error('openai 500'));
    h.batchReleaseSpend.mockRejectedValueOnce(new Error('mongo down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('openai 500');

    expect(h.releaseOwnerEmbeddingSpend).toHaveBeenCalledWith(
      expect.objectContaining({ owner: { type: 'user', id: 'owner-1' }, estimatedMicroUsd: 100 })
    );
  });

  it('a retryable (rate-limit) denial on a non-final attempt is handed back for a delayed redelivery, not thrown', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    const rateDenial = await denial('rate limit stayed exhausted', true);
    Object.assign(rateDenial, { retryAfterMs: 42_100 });
    h.enforceEmbeddingSpendGate.mockRejectedValueOnce(rateDenial);
    h.deferFailureIfRetryable.mockResolvedValue(true);

    const result = await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'm1' }] });
    expect(h.deferFailureIfRetryable).toHaveBeenCalled();
    expect(h.returnRecordForRedelivery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ delaySeconds: FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC, jitterSeconds: 60 })
    );
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
    expect((mockLogger as { error: ReturnType<typeof vi.fn> }).error).not.toHaveBeenCalled();
  });

  it('floors the redelivery delay so the delivery budget spans what a thrown failure spanned', () => {
    // A thrown failure waits out the visibility timeout (pinned to infra/queues.ts by
    // sqsDelivery.test.ts); a near-reset window must not bring the message back sooner, or the
    // deliveries burn out in a couple of minutes.
    expect(FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC).toBeGreaterThanOrEqual(
      FAB_FILE_VECTORIZE_VISIBILITY_TIMEOUT_SEC
    );
    expect(rateDenialRedeliveryDelaySeconds(1)).toBe(FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC);
    expect(rateDenialRedeliveryDelaySeconds(undefined)).toBe(FAB_FILE_VECTORIZE_RATE_DENIAL_MIN_REDELIVERY_SEC);
    // A reset beyond the floor is still honoured (rounded up to whole seconds).
    expect(rateDenialRedeliveryDelaySeconds(400_100)).toBe(401);
  });

  it('a retryable denial on the final attempt marks the file failed and throws to the DLQ', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.enforceEmbeddingSpendGate.mockRejectedValueOnce(await denial('rate limit stayed exhausted', true));
    h.deferFailureIfRetryable.mockResolvedValue(false);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('rate limit stayed exhausted');
    expect(h.returnRecordForRedelivery).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', 'rate limit stayed exhausted');
  });

  it('a non-spend failure on a non-final attempt still throws for SQS to retry', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValueOnce(new Error('openai 500'));
    h.deferFailureIfRetryable.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('openai 500');
    expect(h.returnRecordForRedelivery).not.toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - usage ledger', () => {
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null); // cache miss -> the ledger call is in play
    h.enforceEmbeddingSpendGate.mockResolvedValue({ owner: { type: 'user', id: 'owner-1' } });
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
  });

  it('records a UsageEvent attributed to the lake, bypassing credit billing', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.recordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        dataLakeId: 'lake-1',
        feature: 'embedding',
        bypassCreditBilling: true,
        inputTokens: 5,
        // getEmbeddingModelCost is mocked as a flat 0.0001 USD return (see spend-gate describe
        // above) -> ceil(0.0001*1e6)/1e6 = 0.0001.
        costUsd: 0.0001,
      }),
      expect.anything()
    );
  });

  it('records a turn-attached file unbilled when operational billing does not apply', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'embedding', inputTokens: 5, costUsd: 0.0001, settledCredits: undefined }),
      expect.anything()
    );
    expect(h.recordOperationalUsage.mock.calls[0][1].db.creditTransactions).toBeUndefined();
  });

  it('never records on a cache hit (no spend occurred)', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getEmbedding.mockResolvedValue([0.1, 0.2, 0.3]); // cache hit

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.recordOperationalUsage).not.toHaveBeenCalled();
  });

  it('a recordOperationalUsage failure never fails the vectorize run', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.recordOperationalUsage.mockRejectedValueOnce(new Error('ledger down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
  });

  it('an organization lookup failure never fails the vectorize run (the embeddings are already paid for by this point)', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    // The default user fixture has no organizationId, which skips the lookup branch entirely -
    // this test needs it set so organizationRepository.findById is actually reached and rejected.
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ id: 'u1', organizationId: 'org-1' });
    h.organizationFindById.mockRejectedValueOnce(new Error('org lookup down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.organizationFindById).toHaveBeenCalledWith('org-1');
    // The ledger write still happens (organization just resolves to null), so this is not
    // silently skipped along with the failure - it degrades gracefully instead.
    expect(h.recordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ organization: null }),
      expect.anything()
    );
  });
});

describe('fabFileVectorize handler - notification failures are non-fatal (human review)', () => {
  // This message must actually complete vectorization DURING this call (not already be
  // fully vectorized) so it reaches the isFileVectorized branch at lines 233-253 rather than
  // returning early at the top-of-handler idempotency check (lines 81-88). A throw from the
  // vectorize-complete push there must not stop the batch claim/increment that follows it:
  // the file is already persisted vectorized:true by that point, so a stranded claim here
  // would never get another chance (the next retry hits the idempotency early-return).
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
    sourceType: FabFileSourceType.SLACK,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 0,
      embeddedCharCount: 0,
    });
    h.claimFileStatus.mockResolvedValue(true);
    h.incrementCounter.mockResolvedValue({ vectorizedFiles: 1, failedFiles: 0, totalFiles: 1 });
    h.claimIndexNotification.mockResolvedValue(true);
    // `vi.clearAllMocks()` above resets call history but NOT a mockRejectedValue/mockResolvedValue
    // set by an earlier test - reset explicitly so one test's rejection can't leak into the next.
    h.notifySlackIndexingComplete.mockResolvedValue(undefined);
  });

  it('a rejecting sendToClient does not prevent the batch claim/increment from completing', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    (sendToClient as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('socket gone'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['chunking', 'uploaded', 'pending'], 'complete');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
  });

  it('clears the stale duplicate-name error on completion with exactly { id, error: null }', async () => {
    h.findAccessibleById.mockResolvedValue({
      ...unvectorizedFile('batch-1'),
      error: 'Knowledge in the workbench with the fileName a.txt already exists',
    });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.fabFileUpdate).toHaveBeenCalledTimes(1);
    expect(h.fabFileUpdate.mock.calls[0][0]).toStrictEqual({ id: 'ff1', error: null });
  });

  it('leaves an unrelated file error alone on completion', async () => {
    h.findAccessibleById.mockResolvedValue({ ...unvectorizedFile('batch-1'), error: 'something else broke' });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.fabFileUpdate).not.toHaveBeenCalled();
  });

  it('#2027: notifies Slack on completion, and a rejection does not prevent the batch claim/increment', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.notifySlackIndexingComplete.mockRejectedValue(new Error('slack unreachable'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.claimIndexNotification).toHaveBeenCalledWith('ff1', 'slack');
    expect(h.notifySlackIndexingComplete).toHaveBeenCalledWith(unvectorizedFile('batch-1'), mockLogger);
    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['chunking', 'uploaded', 'pending'], 'complete');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
  });

  it('#2027: skips the Slack notification, without failing, when the claim is already taken (redelivery)', async () => {
    // Proves "at most once": a redelivered or concurrent completion message for the same file
    // must not post the reply a second time, even though the rest of completion still proceeds.
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.claimIndexNotification.mockResolvedValue(false);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.claimIndexNotification).toHaveBeenCalledWith('ff1', 'slack');
    expect(h.notifySlackIndexingComplete).not.toHaveBeenCalled();
    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['chunking', 'uploaded', 'pending'], 'complete');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
  });

  it('#2027: a rejecting claim does not prevent the batch claim/increment from completing', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.claimIndexNotification.mockRejectedValue(new Error('db unreachable'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.notifySlackIndexingComplete).not.toHaveBeenCalled();
    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['chunking', 'uploaded', 'pending'], 'complete');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
  });

  it('never claims or sends the Slack notification for a non-Slack-origin file', async () => {
    // The claim write and the notifier both cost something for a file that will never be
    // Slack-notified anyway (notifySlackIndexingComplete no-ops on sourceType); this proves the
    // sourceType gate skips both up front instead of paying for a claim nothing will use.
    h.findAccessibleById.mockResolvedValue({
      ...unvectorizedFile('batch-1'),
      sourceType: FabFileSourceType.GOOGLE_DRIVE,
    });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.claimIndexNotification).not.toHaveBeenCalled();
    expect(h.notifySlackIndexingComplete).not.toHaveBeenCalled();
    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['chunking', 'uploaded', 'pending'], 'complete');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
  });
});

describe('fabFileVectorize handler - retry gating (#1412)', () => {
  // The gate's own attempt-counting/heartbeat behavior is unit-tested directly against
  // deferFailureIfRetryable in dataLakeBatchProgress.test.ts; here we only need to prove the
  // handler wires it correctly: defer -> rethrow with nothing accounted, no-defer -> account
  // exactly like before this fix existed.
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });
  const RATE_LIMIT_ERR = 'rate limit exceeded';

  beforeEach(() => {
    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.writeFirstFailure.mockResolvedValue(true);
  });

  it('when deferred (non-final attempt), rethrows with no batch/file accounting', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValue(new Error(RATE_LIMIT_ERR));
    h.deferFailureIfRetryable.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(RATE_LIMIT_ERR);
    expect(h.deferFailureIfRetryable).toHaveBeenCalledWith(expect.anything(), FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT, {
      fabFileId: 'ff1',
      batchId: 'batch-1',
      action: 'Vectorization',
      errorMessage: RATE_LIMIT_ERR,
      logger: mockLogger,
    });
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
    expect(h.updateFileStatus).not.toHaveBeenCalled();
    expect(h.incrementCounters).not.toHaveBeenCalled();
  });

  it('the operator-facing auth-failure warning still fires when deferred, even though nothing persists', async () => {
    const authError = Object.assign(new Error('OPENAI_API_KEY is not set'), { name: 'EmbeddingAuthError' });
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValue(authError);
    h.deferFailureIfRetryable.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('embedding auth'));
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
  });

  it('when not deferred (final attempt), accounts the failure into both counters atomically', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValue(new Error(RATE_LIMIT_ERR));
    h.deferFailureIfRetryable.mockResolvedValue(false);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(RATE_LIMIT_ERR);
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', RATE_LIMIT_ERR);
    expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', RATE_LIMIT_ERR);
    // One atomic call for both counters, so a crash between two sequential $inc writes can
    // never misclassify a processing failure as an upload one (#1412).
    expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
    // Raised only once the guarded $inc has landed - updateFileStatus already stamped it false, so
    // revertFileFailure can attribute a decrement to this entry rather than another file's.
    expect(h.markFailureCounted).toHaveBeenCalledWith('batch-1', 'ff1', true);
  });

  it('leaves the entry uncounted when the guarded failure $inc was swallowed', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValue(new Error(RATE_LIMIT_ERR));
    h.deferFailureIfRetryable.mockResolvedValue(false);
    h.incrementCounters.mockResolvedValue(null); // batch already terminal

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(RATE_LIMIT_ERR);
    expect(h.markFailureCounted).not.toHaveBeenCalled();
  });

  it('a deferred failure followed by a successful retry never touches failedFiles', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockRejectedValue(new Error(RATE_LIMIT_ERR));
    h.deferFailureIfRetryable.mockResolvedValue(true);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(RATE_LIMIT_ERR);
    expect(h.incrementCounters).not.toHaveBeenCalled();

    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 0,
      embeddedCharCount: 0,
    });
    h.claimFileStatus.mockResolvedValue(true);
    h.incrementCounter.mockResolvedValue({ vectorizedFiles: 1, failedFiles: 0, totalFiles: 1 });

    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['chunking', 'uploaded', 'pending'], 'complete');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
    expect(h.incrementCounters).not.toHaveBeenCalled();
    expect(h.updateFileStatus).not.toHaveBeenCalledWith('batch-1', 'ff1', 'failed', expect.anything());
  });
});

describe('fabFileVectorize handler - embeddingModel discriminator stamp', () => {
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.getAtlasIndexForModel.mockReturnValue({ name: 'idx', numDimensions: 3 });
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 0,
      embeddedCharCount: 0,
    });
  });

  it('stamps the chunk embeddingModel once the whole file is fully vectorized', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.stampChunkEmbeddingModel).toHaveBeenCalledWith(
      'ff1',
      'text-embedding-3-small',
      expect.objectContaining({ db: expect.anything() }),
      {
        vectorized: true,
        vectorizedChunkCount: 1,
        isVectorizing: false,
        embeddedChunkCount: 0,
        embeddedCharCount: 0,
        error: null,
        vectorsPendingSince: null,
        vectorizeRepairAttempts: 0,
        vectorizeRepairAttemptedAt: null,
        vectorizeFailureCause: null,
        // The handler is the only caller that knows which model it just embedded with, so it is
        // the only one allowed to move the FILE-level label.
        stampFile: true,
      }
    );
  });

  it('throws before writing a chunk vector whose width does not match the model Atlas index', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.getAtlasIndexForModel.mockReturnValue({ name: 'idx', numDimensions: 5 });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/dimensions/);

    expect(h.chunkUpdate).not.toHaveBeenCalled();
    expect(h.stampChunkEmbeddingModel).not.toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - self-host OpenSearch dual-write', () => {
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.getAtlasIndexForModel.mockReturnValue({ name: 'idx', numDimensions: 3 });
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 0,
      embeddedCharCount: 0,
    });
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
  });

  it('indexes the vectorized chunks when self-host OpenSearch is enabled', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.indexChunks).toHaveBeenCalledTimes(1);
    expect(h.chunkUpdate).toHaveBeenCalled();
  });

  it('stamps embeddingModel onto the chunks passed to indexChunks (the same objects Mongo was given)', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    const indexedChunks = h.indexChunks.mock.calls[0][0];
    expect(indexedChunks).toEqual([expect.objectContaining({ id: 'c1', embeddingModel: 'text-embedding-3-small' })]);
  });

  it('persists embeddingModel on the chunk in the SAME write as its vector', async () => {
    // The label and the vector it describes must land together: a chunk whose label names a model
    // other than the one that produced its vector is matched by that model's Atlas filter and
    // scored against vectors from a different space - silently wrong hits, at a width that may not
    // even match. Writing both in one `update` is what makes that state unrepresentable, and it is
    // also what lets the file-complete stamp DETECT a mid-ingest credential change (the file's
    // chunks then declare two models) instead of flattening it to whichever message finished last.
    h.selfHostOpenSearchEnabled.mockReturnValue(false);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.chunkUpdate).toHaveBeenCalledTimes(1);
    expect(h.chunkUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'c1',
      vector: [0.1, 0.2, 0.3],
      embeddingModel: 'text-embedding-3-small',
    });
  });

  it('never calls indexChunks when self-host OpenSearch is disabled', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(false);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.indexChunks).not.toHaveBeenCalled();
  });

  it('fails open on an indexing error - the Mongo write and stamp still complete, no throw', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockRejectedValue(new Error('cluster unreachable'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.chunkUpdate).toHaveBeenCalled();
    expect(h.stampChunkEmbeddingModel).toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalled();
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
  });

  it('persists retrievalIndexModel with the chunk vector, so index residency does not wait on the stamp', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.chunkUpdate).toHaveBeenCalledTimes(1);
    expect(h.chunkUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'c1',
      vector: [0.1, 0.2, 0.3],
      embeddingModel: 'text-embedding-3-small',
      retrievalIndexModel: 'text-embedding-3-small',
    });
  });

  it('confirms residency only for the chunks the index actually accepted', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue([]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.confirmRetrievalIndexed).toHaveBeenCalledWith([], 'text-embedding-3-small');
    expect(h.chunkUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'c1',
      vector: [0.1, 0.2, 0.3],
      embeddingModel: 'text-embedding-3-small',
      retrievalIndexModel: 'text-embedding-3-small',
    });
  });

  it('records confirmed residency after a successful index write', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.confirmRetrievalIndexed).toHaveBeenCalledWith(['c1'], 'text-embedding-3-small');
    expect(h.clearRetrievalIndexConfirmed).not.toHaveBeenCalled();
  });

  it('clears a stale confirm for a chunk the index no longer accepted - a rollback must not leave the old stamp live', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue([]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.clearRetrievalIndexConfirmed).toHaveBeenCalledWith(['c1'], 'text-embedding-3-small');
  });

  it('fails open when the residency confirmation write fails - the file just stays scan-only', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);
    h.confirmRetrievalIndexed.mockRejectedValueOnce(new Error('mongo unavailable'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.stampChunkEmbeddingModel).toHaveBeenCalled();
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
  });

  it('never confirms residency when self-host OpenSearch is disabled', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(false);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.confirmRetrievalIndexed).not.toHaveBeenCalled();
  });

  it('stamps the model it actually embedded with when a keyless stage falls back', async () => {
    // The corpus-mislabelling hazard: on a stage with no provider key the vectorizer embeds on
    // Bedrock, and every downstream key - the cache entry, the Atlas width guard, both chunk
    // stamps - has to follow that model rather than the one the payload asked for. Stamping
    // ada-002 onto Titan vectors would make them unsearchable and silently wrong.
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({
      config: {},
      missing: null,
      model: 'amazon.titan-embed-text-v2:0',
    });
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.chunkUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'c1',
      vector: [0.1, 0.2, 0.3],
      embeddingModel: 'amazon.titan-embed-text-v2:0',
      retrievalIndexModel: 'amazon.titan-embed-text-v2:0',
    });
    expect(h.stampChunkEmbeddingModel).toHaveBeenCalledWith(
      expect.anything(),
      'amazon.titan-embed-text-v2:0',
      expect.anything(),
      expect.anything()
    );
  });

  it('leaves retrievalIndexModel unwritten when self-host OpenSearch is disabled', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(false);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.chunkUpdate.mock.calls[0][0]).not.toHaveProperty('retrievalIndexModel');
  });

  // The bug: this message's chunks reach OpenSearch, then the file never finishes - the spend gate
  // denies a later message terminally, SQS retries run out, or a purge lands mid-flight - so
  // stampChunkEmbeddingModel never runs. Every removal path resolves the index to hit from the
  // chunk rows, so residency has to be on them already or those documents are unreachable forever.
  it('records residency on a message that leaves the file short of complete, with no stamp', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);
    h.findAccessibleById.mockResolvedValue({ ...unvectorizedFile(undefined), chunkCount: 5 });
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 1,
      embeddedCharCount: 11,
    });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.stampChunkEmbeddingModel).not.toHaveBeenCalled();
    expect(h.chunkUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'c1',
      vector: [0.1, 0.2, 0.3],
      embeddingModel: 'text-embedding-3-small',
      retrievalIndexModel: 'text-embedding-3-small',
    });
  });

  it('a terminal spend denial on a later message is consumed, leaving the earlier residency in place', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    h.indexChunks.mockResolvedValue(['c1']);
    // batchId present: the spend gate is the data-lake path only.
    h.findAccessibleById.mockResolvedValue({ ...unvectorizedFile('batch-1'), chunkCount: 5 });
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 1,
      embeddedCharCount: 11,
    });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    const { dataLakeService } = await import('@bike4mind/services');
    h.enforceEmbeddingSpendGate.mockRejectedValueOnce(
      new dataLakeService.EmbeddingSpendDeniedError('lake cap reached', { retryable: false })
    );

    vi.mocked(fabFileChunkRepository.findById).mockImplementationOnce(
      async () =>
        ({
          id: 'c2',
          text: 'another chunk',
          tokenCount: 5,
          vector: [],
        }) as never
    );
    await expect(
      dispatch(makeEvent({ ...payload, chunkIds: ['c2'] }), {} as never, mockLogger)
    ).resolves.toBeUndefined();

    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('denied by spend gate'));
    expect(h.stampChunkEmbeddingModel).not.toHaveBeenCalled();
    // Only the first message wrote chunks; the residency it recorded is all a later removal has.
    expect(h.chunkUpdate).toHaveBeenCalledTimes(1);
    expect(h.chunkUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'c1',
      vector: [0.1, 0.2, 0.3],
      embeddingModel: 'text-embedding-3-small',
      retrievalIndexModel: 'text-embedding-3-small',
    });
  });
});

describe('fabFileVectorize handler - partial rollup write is guarded', () => {
  // Two messages for one file. The one that finishes last stamps the terminal state; the other
  // is still holding the smaller rollup it measured earlier. That late write must not land as a
  // plain update, or the file sits below chunkCount with isVectorizing on and drops out of
  // retrieval permanently.
  const partialFile = () => ({
    id: 'ff1',
    vectorized: false,
    chunkCount: 10,
    vectorizedChunkCount: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.getAtlasIndexForModel.mockReturnValue({ name: 'idx', numDimensions: 3 });
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.findAccessibleById.mockResolvedValue(partialFile());
  });

  it('routes a not-complete rollup through the guarded advance, never a plain update', async () => {
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 8,
      embeddedChunkCount: 8,
      embeddedCharCount: 80,
    });
    h.advanceVectorizeProgress.mockResolvedValue(true);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.advanceVectorizeProgress).toHaveBeenCalledWith(
      'ff1',
      8,
      { embeddedChunkCount: 8, embeddedCharCount: 80 },
      null
    );
    expect(h.fabFileUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ isVectorizing: true }));
    expect(h.stampChunkEmbeddingModel).not.toHaveBeenCalled();
  });

  it('completes normally when the guard rejects the stale rollup', async () => {
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 8,
      embeddedChunkCount: 8,
      embeddedCharCount: 80,
    });
    h.advanceVectorizeProgress.mockResolvedValue(false);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.writeFirstFailure).not.toHaveBeenCalled();
    expect(h.stampChunkEmbeddingModel).not.toHaveBeenCalled();
  });
});

// #2791: the substitution in resolveEmbeddingWithKeylessFallback is resolved independently in every
// message of a file's vectorize fan-out, so a credential appearing or lapsing mid-ingest used to
// split one file across two vector spaces at two widths - detected at file completion by
// resolveFileLabel, but only after the second space had been paid for and written.
describe('fabFileVectorize handler - second embedding space refusal', () => {
  const TITAN = 'amazon.titan-embed-text-v2:0';
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.getAtlasIndexForModel.mockReturnValue({ name: 'idx', numDimensions: 3 });
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 0,
      embeddedCharCount: 0,
    });
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.writeFirstFailure.mockResolvedValue(true);
    h.selfHostOpenSearchEnabled.mockReturnValue(false);
    // Nothing embedded yet: the default every other describe in this file relies on.
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([]);
    // Pinned explicitly because vi.clearAllMocks() clears calls but NOT implementations, so an
    // earlier describe's mockResolvedValue(true) would otherwise still be in force here and defer
    // every refusal as a non-final attempt. false = final attempt, which is what accounts the
    // failure; the retry-path test below opts back into true.
    h.deferFailureIfRetryable.mockResolvedValue(false);
  });

  it('refuses when a lapsed credential substitutes a model the file holds no vectors in', async () => {
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce(['text-embedding-3-small']);
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: TITAN });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/already holds vectors/);

    expect(h.chunkUpdate).not.toHaveBeenCalled();
    expect(h.stampChunkEmbeddingModel).not.toHaveBeenCalled();
  });

  it('refuses BEFORE spending, so the refused half is never paid for', async () => {
    // The whole point of refusing in the consumer rather than reporting at completion: by the time
    // resolveFileLabel can see the split, both spaces have been embedded and the repair is a full
    // re-embed. The guard therefore sits upstream of the cache, the spend gate and getVector.
    //
    // batchId set deliberately: the spend gate only runs for data-lake work (resolveIngestSpendScope
    // returns null without it), so asserting it was skipped on a turn-attached file would pass
    // vacuously whether the guard exists or not.
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce(['text-embedding-3-small']);
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: TITAN });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.enforceEmbeddingSpendGate).not.toHaveBeenCalled();
    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.getEmbedding).not.toHaveBeenCalled();
  });

  it('still reaches the spend gate on a data-lake file the guard allows', async () => {
    // The control for the test above: same batchId, same path, guard satisfied. Without this, a
    // spend gate that had silently stopped being called at all would make that assertion pass.
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce(['text-embedding-3-small']);

    vi.mocked(fabFileChunkRepository.findById).mockImplementationOnce(
      async () =>
        ({
          id: 'c1',
          text: 'missing chunk',
          tokenCount: 5,
          vector: [],
        }) as never
    );

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.enforceEmbeddingSpendGate).toHaveBeenCalled();
    expect(h.chunkUpdate).toHaveBeenCalled();
  });

  // The load-bearing case for checking UNCONDITIONALLY rather than only when the substitution
  // fired. Here no substitution happens - the message resolves exactly the model it requested - and
  // it is still the message that would open a second space, because the file's existing vectors are
  // the substituted ones from before the credential came back. A guard gated on
  // `embeddingModel !== requestedEmbeddingModel` passes this through and splits the file.
  it('refuses when a credential APPEARING mid-ingest resolves the requested model into a Titan file', async () => {
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce([TITAN]);
    // No mockReturnValueOnce: the default echoes the request, i.e. no fallback fired.

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/already holds vectors/);

    expect(h.chunkUpdate).not.toHaveBeenCalled();
  });

  it('proceeds on the first message of a file, when nothing is embedded yet', async () => {
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce([]);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.chunkUpdate.mock.calls[0][0]).toStrictEqual({
      id: 'c1',
      vector: [0.1, 0.2, 0.3],
      embeddingModel: 'text-embedding-3-small',
    });
  });

  it('proceeds when the resolved model is the space the file is already in', async () => {
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce(['text-embedding-3-small']);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.chunkUpdate).toHaveBeenCalled();
  });

  it('lets an ALREADY-split file continue in a space it is in, rather than stranding it', async () => {
    // That damage predates this guard and only resolveFileLabel can report it. Refusing here would
    // hold the file short of the file-complete stamp that blanks its label, turning a detected
    // split into a silent one.
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce([TITAN, 'text-embedding-3-small']);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.chunkUpdate).toHaveBeenCalled();
  });

  it('refuses a THIRD space on an already-split file, and names both spaces it found', async () => {
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce([TITAN, 'text-embedding-3-small']);
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: 'voyage-3' });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(
      /amazon\.titan-embed-text-v2:0, text-embedding-3-small/
    );

    expect(h.chunkUpdate).not.toHaveBeenCalled();
  });

  it('persists user-safe copy, never the operator detail naming both models', async () => {
    // FabFile.error renders verbatim in non-admin tooltips, and the error's own message names both
    // embedding models - meaningless to a user, and not something they can act on.
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce(['text-embedding-3-small']);
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: TITAN });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.writeFirstFailure).toHaveBeenCalledWith(
      'ff1',
      'This file could not be finished indexing for semantic search because the embedding service changed while it was being indexed. Re-index the file to complete it.'
    );
    const stored = h.writeFirstFailure.mock.calls[0][1] as string;
    expect(stored).not.toContain(TITAN);
    expect(stored).not.toContain('text-embedding-3-small');
    // Operator detail still reaches the logs.
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('embedding space conflict'));
  });

  it('rides the normal retry path on a non-final delivery, so a returning credential can still win', async () => {
    // Redelivery is cheap and a rotation often completes within the queue's 3 attempts; a split
    // file is not repairable without a full re-embed. So the refusal must not be terminal.
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValueOnce(['text-embedding-3-small']);
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: TITAN });
    h.deferFailureIfRetryable.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.deferFailureIfRetryable).toHaveBeenCalledWith(expect.anything(), FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT, {
      fabFileId: 'ff1',
      batchId: undefined,
      action: 'Vectorization',
      errorMessage: expect.stringContaining('Refusing to embed'),
      logger: mockLogger,
    });
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - keyless substitute on a deployment that has the requested model', () => {
  const TITAN = 'amazon.titan-embed-text-v2:0';
  const lakeFile = { id: 'ff1', batchId: 'batch-1', vectorized: false, chunkCount: 1, vectorizedChunkCount: 0 };

  beforeEach(() => {
    vi.clearAllMocks();
    h.getAtlasIndexForModel.mockReturnValue({ name: 'idx', numDimensions: 3 });
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.computeChunkVectorRollup.mockResolvedValue({
      terminalChunkCount: 1,
      embeddedChunkCount: 0,
      embeddedCharCount: 0,
    });
    h.findAccessibleById.mockResolvedValue(lakeFile);
    h.writeFirstFailure.mockResolvedValue(true);
    h.selfHostOpenSearchEnabled.mockReturnValue(false);
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([]);
    h.hasVectorizedFileInEmbeddingSpace.mockResolvedValue(false);
    h.deferFailureIfRetryable.mockResolvedValue(false);
  });

  it('fails the file instead of embedding it with the substitute', async () => {
    h.hasVectorizedFileInEmbeddingSpace.mockResolvedValue(true);
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: TITAN });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(
      /No credential for text-embedding-3-small/
    );

    expect(h.hasVectorizedFileInEmbeddingSpace).toHaveBeenCalledWith('text-embedding-3-small');
    expect(h.getVector).not.toHaveBeenCalled();
    // The refusal must sit upstream of the cache and the spend gate: a regression that moves it
    // after enforceEmbeddingSpendGate still throws, but reserves lake spend first.
    expect(h.getEmbedding).not.toHaveBeenCalled();
    expect(h.enforceEmbeddingSpendGate).not.toHaveBeenCalled();
    expect(h.chunkUpdate).not.toHaveBeenCalled();
    expect(h.stampChunkEmbeddingModel).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledWith(
      'ff1',
      'This file could not be indexed for semantic search because the embedding service was unavailable. It will not be found by knowledge search until it is re-indexed.'
    );
    expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', expect.any(String));
    expect(sendToClient).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ action: 'update_file_chunk_vector_status', vectorizeStatus: 'failed' })
    );
  });

  it('leaves the file pending on a non-final delivery, so a restored credential can still embed it', async () => {
    h.hasVectorizedFileInEmbeddingSpace.mockResolvedValue(true);
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: TITAN });
    h.deferFailureIfRetryable.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

    expect(h.writeFirstFailure).not.toHaveBeenCalled();
    expect(h.chunkUpdate).not.toHaveBeenCalled();
  });

  it('keeps the substitute on a deployment with no file in the requested model', async () => {
    h.resolveEmbeddingWithKeylessFallback.mockReturnValueOnce({ config: {}, missing: null, model: TITAN });

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.chunkUpdate.mock.calls[0][0]).toMatchObject({ id: 'c1', embeddingModel: TITAN });
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
  });

  it('does not read the corpus when the requested model resolved', async () => {
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.hasVectorizedFileInEmbeddingSpace).not.toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - credit billing outside a data lake', () => {
  const unvectorizedFile = (batchId?: string) => ({
    id: 'ff1',
    batchId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.isOperationalBillingEnabled.mockResolvedValue(true);
    h.reserveRequestCredits.mockResolvedValue({ refund: h.reservationRefund, settle: h.reservationSettle });
    h.reservationSettle.mockResolvedValue(1);
    h.deferFailureIfRetryable.mockReset().mockResolvedValue(false);
    h.enforceFileEmbeddingSpendWindow.mockResolvedValue({ release: h.fileWindowRelease });
  });

  it('gives the window reservation back when the provider call fails', async () => {
    h.getVector.mockRejectedValueOnce(new Error('provider 503'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('provider 503');

    expect(h.fileWindowRelease).toHaveBeenCalledTimes(1);
  });

  it('gives the window reservation back when the holder cannot cover the credit hold', async () => {
    h.reserveRequestCredits.mockRejectedValueOnce(
      Object.assign(new Error('insufficient credits'), { additionalInfo: { errorCode: 'insufficient_credits' } })
    );
    h.writeFirstFailure.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.fileWindowRelease).toHaveBeenCalledTimes(1);
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', 'insufficient credits');
  });

  it('keeps the provider error when giving the window reservation back also fails', async () => {
    h.getVector.mockRejectedValueOnce(new Error('provider 503'));
    h.fileWindowRelease.mockRejectedValueOnce(new Error('cache down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('provider 503');

    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('failed to release reservation'));
  });

  it('defers, without failing the file, when the window limits cannot be read on a non-final delivery', async () => {
    const { fileEmbeddingService } = await import('@bike4mind/services');
    h.enforceFileEmbeddingSpendWindow.mockRejectedValueOnce(
      new fileEmbeddingService.FileEmbeddingLimitResolutionError('could not resolve file embedding limits')
    );
    h.deferFailureIfRetryable.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(
      'could not resolve file embedding limits'
    );

    expect(h.writeFirstFailure).not.toHaveBeenCalled();
  });

  it('gives the window reservation back, and rethrows for a retry, when the billing check fails', async () => {
    h.isOperationalBillingEnabled.mockRejectedValueOnce(new Error('plan lookup down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(
      'File indexing is temporarily unavailable'
    );

    expect(h.fileWindowRelease).toHaveBeenCalledTimes(1);
    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
    expect(h.getVector).not.toHaveBeenCalled();
  });

  it('keeps the window reservation once the embedding succeeded', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.fileWindowRelease).not.toHaveBeenCalled();
  });

  it('stores user-safe copy when the window limits cannot be read on the last delivery', async () => {
    const { fileEmbeddingService } = await import('@bike4mind/services');
    h.enforceFileEmbeddingSpendWindow.mockRejectedValueOnce(
      new fileEmbeddingService.FileEmbeddingLimitResolutionError('could not resolve file embedding limits')
    );
    h.writeFirstFailure.mockResolvedValue(true);

    await dispatch(makeEvent(payload), {} as never, mockLogger).catch(() => undefined);

    expect(h.writeFirstFailure).toHaveBeenCalledWith(
      'ff1',
      'File indexing is temporarily unavailable. Re-index the file to try again.'
    );
  });

  it("reserves the uploader's file embedding window before any credit hold", async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.enforceFileEmbeddingSpendWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        estimatedTokens: 5,
        reservationId: expect.stringMatching(/^ff1:.+:[0-9a-f]{64}$/),
      })
    );
    expect(h.enforceFileEmbeddingSpendWindow.mock.invocationCallOrder[0]).toBeLessThan(
      h.reserveRequestCredits.mock.invocationCallOrder[0]
    );
  });

  it('names a redelivery of the same uncommitted job with the same reservation id', async () => {
    h.getVector.mockRejectedValueOnce(new Error('temporary provider failure'));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('temporary provider failure');
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    const [first, second] = h.enforceFileEmbeddingSpendWindow.mock.calls.map(
      ([params]) => (params as { reservationId: string }).reservationId
    );
    expect(second).toBe(first);
  });

  it('fails the file with the window message, without billing, embedding or retrying, on a window denial', async () => {
    h.enforceFileEmbeddingSpendWindow.mockRejectedValueOnce(
      new h.FileEmbeddingSpendDeniedError('file indexing limit reached')
    );
    h.writeFirstFailure.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', 'file indexing limit reached');
    // Owner-only, so the free repair sweep never retries a file the window refused.
    expect(h.recordVectorizeFailure).toHaveBeenCalledWith('ff1', 'access');
  });

  it('refuses a repair while indexing is paused, without embedding', async () => {
    h.assertFileEmbeddingNotPaused.mockRejectedValueOnce(new h.FileEmbeddingSpendDeniedError('indexing is paused'));
    h.writeFirstFailure.mockResolvedValue(true);

    await expect(dispatch(makeEvent({ ...payload, repair: true }), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.enforceFileEmbeddingSpendWindow).not.toHaveBeenCalled();
    expect(h.recordVectorizeFailure).toHaveBeenCalledWith('ff1', 'access');
  });

  it('does not apply the file window to data-lake work', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.enforceFileEmbeddingSpendWindow).not.toHaveBeenCalled();
  });

  it('asks the billing policy about the uploader with the plan resolver', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.isOperationalBillingEnabled).toHaveBeenCalledWith(expect.anything(), mockLogger, {
      user: expect.objectContaining({ id: 'u1' }),
      organization: null,
      activePlans: activePlanResolver,
    });
  });

  it('reserves before embedding, settles after, and records the settled credits', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.reserveRequestCredits).toHaveBeenCalledWith(
      expect.objectContaining({ requiredCredits: 1, enforceCredits: true, featureLabel: 'file indexing' })
    );
    expect(h.reserveRequestCredits.mock.invocationCallOrder[0]).toBeLessThan(h.getVector.mock.invocationCallOrder[0]);
    expect(h.reservationSettle).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ type: 'text_generation_usage', inputTokens: 5 })
    );
    expect(h.recordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'embedding', settledCredits: 1 }),
      expect.anything()
    );
  });

  it('attributes the indexing charge to the API key that uploaded the file', async () => {
    h.findAccessibleById.mockResolvedValue({ ...unvectorizedFile(undefined), apiKeyId: 'key-1' });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.reservationSettle).toHaveBeenCalledWith(1, expect.objectContaining({ apiKeyId: 'key-1' }));
  });

  it('charges nothing for a repair run, and stops the ledger from debiting on its own', async () => {
    await dispatch(makeEvent({ ...payload, repair: true }), {} as never, mockLogger);

    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ bypassCreditBilling: true }),
      expect.anything()
    );
  });

  it('counts a free Retry of a refused file against the window, once it has reset', async () => {
    await dispatch(makeEvent({ ...payload, repair: true, enforceSpendWindow: true }), {} as never, mockLogger);

    expect(h.enforceFileEmbeddingSpendWindow).toHaveBeenCalledOnce();
    expect(h.getVector).toHaveBeenCalled();
    expect(h.reserveRequestCredits).toHaveBeenCalledWith(
      expect.objectContaining({ requiredCredits: 0, enforceCredits: false })
    );
    expect(h.reservationSettle).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ bypassCreditBilling: true }),
      expect.anything()
    );
  });

  it('still respects the free-tier daily cap on an owner Retry', async () => {
    h.reserveRequestCredits.mockRejectedValueOnce(
      Object.assign(new Error('daily cap reached'), { additionalInfo: { errorCode: 'daily_free_limit_reached' } })
    );

    await dispatch(makeEvent({ ...payload, repair: true, enforceSpendWindow: true }), {} as never, mockLogger);

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.fileWindowRelease).toHaveBeenCalledOnce();
    expect(h.recordVectorizeFailure).toHaveBeenCalledWith('ff1', 'access');
  });

  it('does not embed a free Retry while the window still refuses the owner', async () => {
    h.enforceFileEmbeddingSpendWindow.mockRejectedValueOnce(new h.FileEmbeddingSpendDeniedError('window is full'));
    h.writeFirstFailure.mockResolvedValue(true);

    await dispatch(makeEvent({ ...payload, repair: true, enforceSpendWindow: true }), {} as never, mockLogger);

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.recordVectorizeFailure).toHaveBeenCalledWith('ff1', 'access');
  });

  it.each([
    ['insufficient_credits', 'credits'],
    ['spend_frozen', 'access'],
  ])('stores a %s refusal as the %s cause', async (errorCode, cause) => {
    h.reserveRequestCredits.mockRejectedValueOnce(
      Object.assign(new Error('refused'), { additionalInfo: { errorCode } })
    );

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.recordVectorizeFailure).toHaveBeenCalledWith('ff1', cause);
  });

  it.each([
    ['MongoServerError', 'database'],
    ['Error', 'provider'],
  ])('stores a terminal %s from the embed step as the %s cause', async (name, cause) => {
    h.getVector.mockRejectedValueOnce(Object.assign(new Error('boom'), { name }));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('boom');

    expect(h.recordVectorizeFailure).toHaveBeenCalledWith('ff1', cause);
  });

  it("leaves the owner's embedding window alone on a repair run", async () => {
    await dispatch(makeEvent({ ...payload, repair: true }), {} as never, mockLogger);

    expect(h.enforceFileEmbeddingSpendWindow).not.toHaveBeenCalled();
  });

  it('refuses to repair for a blocked account, which the skipped credit hold would have caught', async () => {
    const { User } = await import('@bike4mind/database');
    vi.mocked(User.findById).mockResolvedValueOnce({ id: 'u1', isBanned: true } as never);

    await dispatch(makeEvent({ ...payload, repair: true }), {} as never, mockLogger);

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.recordVectorizeFailure).toHaveBeenCalledWith('ff1', 'access');
  });

  it('passes the uploading API key to the reserve so its spend freeze and monthly cap gate the indexing', async () => {
    h.findAccessibleById.mockResolvedValue({ ...unvectorizedFile(undefined), apiKeyId: 'key-1' });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.reserveRequestCredits).toHaveBeenCalledWith(
      expect.objectContaining({ spendFreezeApiKey: { keyId: 'key-1' } })
    );
  });

  it('passes no spend-freeze API key to the reserve for a JWT upload', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.reserveRequestCredits.mock.calls[0][0]).not.toHaveProperty('spendFreezeApiKey');
  });

  it('attributes no API key to the indexing charge of a JWT upload', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.reservationSettle.mock.calls[0][1]).not.toHaveProperty('apiKeyId');
  });

  it('fails the file without embedding, and consumes the message, when the holder cannot cover it', async () => {
    const actual = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
    h.reserveRequestCredits.mockRejectedValue(
      actual.insufficientCreditsError('You do not have enough credits for file indexing.')
    );
    h.writeFirstFailure.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', 'You do not have enough credits for file indexing.');
  });

  it('fails the file without a retry deferral, and consumes the message, on the free-tier daily cap', async () => {
    const actual = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
    const message = 'Daily free limit reached';
    h.reserveRequestCredits.mockRejectedValue(
      new actual.TooManyRequestsError(message, { errorCode: 'daily_free_limit_reached', retryAfter: 3600 })
    );
    h.writeFirstFailure.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledWith('ff1', message);
  });

  it('refunds the reservation when the provider call fails', async () => {
    h.getVector.mockRejectedValueOnce(new Error('openai 500'));
    h.deferFailureIfRetryable.mockResolvedValue(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('openai 500');

    expect(h.reservationRefund).toHaveBeenCalledTimes(1);
    expect(h.reservationSettle).not.toHaveBeenCalled();
  });

  it.each([
    ['banned', ACCOUNT_BANNED_MESSAGE],
    ['dispute-pending', ACCOUNT_DISPUTE_PENDING_MESSAGE],
    ['suspended', ACCOUNT_SUSPENDED_MESSAGE],
    ['deletion-pending', AI_ACCESS_DELETION_PENDING_MESSAGE],
    ['moderated', AI_ACCESS_REVOKED_MESSAGE],
    ['review-held', AI_ACCESS_PENDING_REVIEW_MESSAGE],
  ])('fails the file once and consumes the message when a %s account is refused AI access', async (_, message) => {
    const { ForbiddenError } = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
    h.reserveRequestCredits.mockRejectedValueOnce(new ForbiddenError(message));
    h.writeFirstFailure.mockResolvedValueOnce(true);
    h.deferFailureIfRetryable.mockResolvedValueOnce(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledExactlyOnceWith('ff1', message);
    expect(h.reservationSettle).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('AI access'));
  });

  it.each(['billing store unavailable', 'unrelated forbidden request'])(
    'keeps retrying a reservation failure: %s',
    async message => {
      const { ForbiddenError } = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
      const error = message === 'unrelated forbidden request' ? new ForbiddenError(message) : new Error(message);
      h.reserveRequestCredits.mockRejectedValueOnce(error);
      h.deferFailureIfRetryable.mockResolvedValueOnce(true);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toBe(error);

      expect(h.getVector).not.toHaveBeenCalled();
      expect(h.deferFailureIfRetryable).toHaveBeenCalledTimes(1);
      expect(h.writeFirstFailure).not.toHaveBeenCalled();
    }
  );

  it('still completes the file when settlement fails after the embeddings were paid for', async () => {
    h.reservationSettle.mockRejectedValueOnce(new Error('ledger down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.chunkUpdate).toHaveBeenCalled();
    expect(h.recordOperationalUsage).toHaveBeenCalledWith(
      expect.objectContaining({ settledCredits: 0 }),
      expect.anything()
    );
  });

  it.each(['billing policy', 'organization lookup'])(
    'retries a failed %s before reserving or embedding, then completes after recovery',
    async source => {
      const error = new Error('store unavailable');
      if (source === 'billing policy') {
        h.isOperationalBillingEnabled.mockRejectedValueOnce(error);
      } else {
        (User.findById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ id: 'u1', organizationId: 'org-1' });
        h.organizationFindById.mockRejectedValueOnce(error);
      }
      h.deferFailureIfRetryable.mockResolvedValueOnce(true);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toMatchObject({ cause: error });

      expect(mockLogger.warn).toHaveBeenCalledWith('embedding-billing-check-retry', {
        fabFileId: 'ff1',
        error: 'store unavailable',
      });
      expect(h.deferFailureIfRetryable).toHaveBeenCalledWith(
        expect.anything(),
        FAB_FILE_VECTORIZE_MAX_RECEIVE_COUNT,
        expect.objectContaining({ fabFileId: 'ff1', action: 'Vectorization' })
      );
      expect(h.writeFirstFailure).not.toHaveBeenCalled();
      expect(h.reserveRequestCredits).not.toHaveBeenCalled();
      expect(h.getVector).not.toHaveBeenCalled();
      expect(h.chunkUpdate).not.toHaveBeenCalled();
      expect(h.recordOperationalUsage).not.toHaveBeenCalled();
      if (source === 'organization lookup') {
        expect(h.isOperationalBillingEnabled).not.toHaveBeenCalled();
      }

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

      expect(h.reserveRequestCredits).toHaveBeenCalledTimes(1);
      expect(h.getVector).toHaveBeenCalledTimes(1);
      expect(h.chunkUpdate).toHaveBeenCalled();
      expect(h.reservationSettle).toHaveBeenCalledTimes(1);
    }
  );

  it('marks the file failed with safe retry advice when billing checks exhaust deliveries', async () => {
    h.isOperationalBillingEnabled.mockRejectedValueOnce(new Error('internal store details'));
    h.writeFirstFailure.mockResolvedValueOnce(true);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(
      'File indexing is temporarily unavailable. Re-index the file to try again.'
    );

    expect(h.writeFirstFailure).toHaveBeenCalledExactlyOnceWith(
      'ff1',
      'File indexing is temporarily unavailable. Re-index the file to try again.'
    );
    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.chunkUpdate).not.toHaveBeenCalled();
    expect(h.recordOperationalUsage).not.toHaveBeenCalled();
  });

  it('never reserves for data-lake work, which its own spend gate governs', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.isOperationalBillingEnabled).not.toHaveBeenCalled();
    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
  });

  it('never reserves on a cache hit', async () => {
    h.getEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
  });
});

describe('fabFileVectorize handler - spend freeze', () => {
  const unvectorizedFile = (batchId?: string, apiKeyId?: string) => ({
    id: 'ff1',
    batchId,
    apiKeyId,
    vectorized: false,
    chunkCount: 1,
    vectorizedChunkCount: 0,
  });
  const frozen = async () => {
    const actual = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
    return actual.spendFrozenError({ scopeType: 'User', frozenAt: new Date('2026-06-08T12:00:00.000Z') });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (fabFileChunkRepository.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'c1',
      text: 'hello world',
      tokenCount: 5,
    });
    h.getEmbedding.mockResolvedValue(null);
    h.getVector.mockResolvedValue([0.1, 0.2, 0.3]);
    h.writeFirstFailure.mockResolvedValue(true);
    h.isOperationalBillingEnabled.mockResolvedValue(false);
    h.enforceEmbeddingSpendGate.mockResolvedValue({ owner: { type: 'user', id: 'owner-1' } });
    h.enforceFileEmbeddingSpendWindow.mockResolvedValue({ release: h.fileWindowRelease });
    h.resolveIngestSpendScope.mockImplementation(async (file: { batchId?: string }) =>
      file.batchId ? { batchId: file.batchId, dataLakeId: 'lake-1' } : null
    );
    h.deferFailureIfRetryable.mockReset().mockResolvedValue(true);
    h.assertSpendNotFrozen.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ['a data-lake file', 'batch-1'],
    ['a non-billable file outside a lake', undefined],
  ])('fails %s once, without embedding or reserving, and consumes the message', async (_, batchId) => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(batchId));
    const error = await frozen();
    h.assertSpendNotFrozen.mockRejectedValueOnce(error);

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.enforceEmbeddingSpendGate).not.toHaveBeenCalled();
    expect(h.enforceFileEmbeddingSpendWindow).not.toHaveBeenCalled();
    expect(h.reserveRequestCredits).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.writeFirstFailure).toHaveBeenCalledExactlyOnceWith('ff1', error.message);
  });

  it('checks the uploader, their organization and the upload key', async () => {
    (User.findById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ id: 'u1', organizationId: 'org-1' });
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined, 'key-1'));

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.assertSpendNotFrozen).toHaveBeenCalledWith(
      { userId: 'u1', organizationId: 'org-1', apiKeyId: 'key-1' },
      expect.anything()
    );
    expect(h.getVector).toHaveBeenCalled();
  });

  it('retries, rather than failing the file, when the freeze cannot be read', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile('batch-1'));
    h.assertSpendNotFrozen.mockRejectedValueOnce(new Error('freeze store down'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('freeze store down');

    expect(h.getVector).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).toHaveBeenCalledTimes(1);
    expect(h.writeFirstFailure).not.toHaveBeenCalled();
  });

  it('skips the check when every chunk is a cache hit', async () => {
    h.findAccessibleById.mockResolvedValue(unvectorizedFile(undefined));
    h.getEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.assertSpendNotFrozen).not.toHaveBeenCalled();
  });
});
