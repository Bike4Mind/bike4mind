import { describe, it, expect, vi, beforeEach } from 'vitest';

// Drive the raw handler: passthrough dispatchWithLogger (no connectDB / real logger)
// and mock the data + service seams. Mirrors sreJob.test.ts.
// Focus: the chunk-failure path must persist a per-file error and account the file as
// failed in its batch (so a bad file is visible instead of silently stuck at
// chunkCount:0), then re-throw so SQS retries then routes to the DLQ.
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => fn,
  // Declared, not spread from the real module: this mock exists to keep `utils`' import-time
  // Config/DB wiring out of the test. Any NEW export the handler starts importing has to be added
  // here too, or it arrives as undefined and the handler misbehaves silently.
  MARK_PAUSED_MAX_ATTEMPTS: 3,
  MARK_PAUSED_RETRY_DELAY_MS: 0, // 0 so the backoff does not add real delay to the suite
}));

type PreparedStub = { args: unknown[] };

const h = vi.hoisted(() => {
  const chunkFabfile = vi.fn();
  // Live transaction nesting depth, so a test can observe WHICH phase runs inside withTransaction
  // (#1681 constraint 3). Tracked by the passthrough itself rather than a per-test
  // mockImplementation, so every other test keeps the exact same behaviour it had before.
  const transactionDepth = { current: 0 };
  return {
    chunkFabfile,
    transactionDepth,
    withTransaction: vi.fn(async (fn: () => unknown) => {
      transactionDepth.current += 1;
      try {
        return await fn();
      } finally {
        transactionDepth.current -= 1;
      }
    }),
    // Prepare is a pure carrier here; commit replays the captured call into `chunkFabfile`, which
    // remains the one seam the assertions below inspect. Deliberately NOT two independent mocks:
    // the split is an execution-context change, not a behavior change, and the tests should keep
    // asserting the single "what did we ask the chunker to do" question.
    prepareFabFileChunks: vi.fn(async (...args: unknown[]) => ({ args })),
    commitFabFileChunks: vi.fn(async (prepared: unknown) =>
      chunkFabfile(...((prepared as PreparedStub | undefined)?.args ?? []))
    ),
    findAccessibleById: vi.fn(),
    markFailedIfNotAlready: vi.fn(),
    supersedeFailureError: vi.fn(async () => null as string | null),
    supersedeFileError: vi.fn(async () => undefined),
    updateFileStatus: vi.fn(),
    incrementCounter: vi.fn(),
    incrementCounters: vi.fn(),
    claimFileStatus: vi.fn(),
    revertFileFailure: vi.fn(),
    reopenFinalizedWithErrors: vi.fn(),
    markFailureCounted: vi.fn(async () => undefined),
    getSettingsValue: vi.fn(),
    sendToClient: vi.fn(async () => undefined),
    finalizeBatchIfComplete: vi.fn(),
    completedBatchStatus: vi.fn(),
    deferFailureIfRetryable: vi.fn(),
    fabFileUpdateOne: vi.fn(() => ({ catch: vi.fn() })),
    userFindById: vi.fn(async () => ({ id: 'u1' })),
    // The lease acquire: truthy doc = claim won (acquired). Default wins; a test overrides it to null
    // to exercise a superseded/duplicate delivery bailing out.
    fabFileFindOneAndUpdate: vi.fn(async (): Promise<{ _id: string } | null> => ({ _id: 'ff1' })),
    selfHostOpenSearchEnabled: vi.fn(() => false),
    recomputeFileChunkPolicyConflict: vi.fn(async () => null),
    detectAdmissionDuplicates: vi.fn(async () => [] as unknown[]),
    resolveScopedSetting: vi.fn(async () => ({ value: 512, source: 'platform' })),
    sendToQueue: vi.fn(),
    fabFileUpdate: vi.fn(async () => null),
    findVectorlessChunkIds: vi.fn(async () => [] as string[]),
    // The resume's committed-space evidence (#2766). Default to "nothing embedded yet", which is
    // what every pre-existing resume test assumes, so they keep taking the file-label arm.
    distinctEmbeddingModelsByFabFileId: vi.fn(async () => [] as string[]),
    countUnlabeledVectorChunksByFabFileId: vi.fn(async () => 0),
    markConvergencePaused: vi.fn(async () => undefined),
  };
});

vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue: h.getSettingsValue },
  dataLakeBatchRepository: {
    updateFileStatus: h.updateFileStatus,
    supersedeFileError: h.supersedeFileError,
    incrementCounter: h.incrementCounter,
    incrementCounters: h.incrementCounters,
    claimFileStatus: h.claimFileStatus,
    revertFileFailure: h.revertFileFailure,
    reopenFinalizedWithErrors: h.reopenFinalizedWithErrors,
    markFailureCounted: h.markFailureCounted,
  },
  fabFileChunkRepository: {
    findVectorlessChunkIds: h.findVectorlessChunkIds,
    distinctEmbeddingModelsByFabFileId: h.distinctEmbeddingModelsByFabFileId,
    countUnlabeledVectorChunksByFabFileId: h.countUnlabeledVectorChunksByFabFileId,
  },
  fabFileRepository: {
    shareable: { findAccessibleById: h.findAccessibleById },
    markFailedIfNotAlready: h.markFailedIfNotAlready,
    recordVectorizeFailure: vi.fn(async () => false),
    supersedeFailureError: h.supersedeFailureError,
    update: h.fabFileUpdate,
    markConvergencePaused: h.markConvergencePaused,
  },
  // Deps for the convergence kill switch (#1676), built eagerly on every message. Never exercised
  // by these user-origin payloads (origin absent -> user work short-circuits before any read), but
  // the named exports must exist so the deps object can be constructed.
  dataLakeRepository: { findById: vi.fn() },
  scopedSettingsRepository: { findOverrides: vi.fn() },
  FabFile: { updateOne: h.fabFileUpdateOne, findOneAndUpdate: h.fabFileFindOneAndUpdate },
  User: { findById: h.userFindById },
  // Run the callback so the commit phase actually executes (and rejects) under test.
  withTransaction: h.withTransaction,
}));

// Whole-module mock, NOT importActual: importActual('@bike4mind/services') loads the package barrel
// (services/dist/index.mjs), whose top-level creditService import throws in this environment - it
// can't even collect. The two admission helpers below are pure and dependency-free; their real
// implementations are covered in admissionContract.test.ts, so this mirror only needs to stay
// behaviorally faithful (deriveAdmissionStatus: conflict->quarantined; admissionDoorLabel: ?? unknown).
vi.mock('@bike4mind/services', () => ({
  // The handler runs chunking in two phases (#1681 constraint 3): prepare (S3 + tokenize) outside
  // the transaction, commit (the writes) inside it. `h.chunkFabfile` stays the SINGLE behavioral
  // seam these tests drive - prepare just carries its arguments forward and commit replays them -
  // so every existing `toHaveBeenCalledWith(user, params, adapters)` assertion still describes what
  // the handler asked for, and a rejection still surfaces from inside `withTransaction`.
  fabFilesService: {
    prepareFabFileChunks: h.prepareFabFileChunks,
    commitFabFileChunks: h.commitFabFileChunks,
  },
  // Owner-altitude chunk-policy resolution (#1662). The resolver never throws; default it to the
  // platform value so the handler proceeds exactly as before these seams existed. scopeForLake
  // (#1676) is only reached for background lake work; stubbed so the deps object can be constructed.
  scopedSettingsService: {
    scopeForFileOwner: vi.fn(() => ({ owner: { id: 'u1', type: 'user' } })),
    resolveScopedSetting: h.resolveScopedSetting,
    scopeForLake: vi.fn(),
  },
  dataLakeService: {
    resolveSpendLevers: vi.fn(async () => ({ vectorizeChunkBatchSize: 50 })),
    recomputeFileChunkPolicyConflict: h.recomputeFileChunkPolicyConflict,
    // #2238. Declared here rather than omitted: an absent export arrives as `undefined`, the
    // handler's call throws, and its own best-effort catch swallows it - so the "no [admission]
    // warn" assertion below would keep passing while the check never ran.
    detectAdmissionDuplicates: h.detectAdmissionDuplicates,
    deriveAdmissionStatus: (conflict: unknown) => (conflict ? 'quarantined' : 'admitted'),
    admissionDoorLabel: (sourceType: string | undefined) => sourceType ?? 'unknown',
  },
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: vi.fn(() => ({ getContentAsBuffer: vi.fn() })),
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: (...a: unknown[]) => h.sendToQueue(...a) }));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: (...a: unknown[]) => h.sendToClient(...a) }));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeBatchProgress', () => ({
  finalizeBatchIfComplete: (...a: unknown[]) => h.finalizeBatchIfComplete(...a),
  completedBatchStatus: (...a: unknown[]) => h.completedBatchStatus(...a),
  deferFailureIfRetryable: (...a: unknown[]) => h.deferFailureIfRetryable(...a),
}));
vi.mock('@bike4mind/common', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
  class ChunkClaimLostError extends Error {
    constructor(public fabFileId: string) {
      super(`Chunk claim for FabFile ${fabFileId} was lost to a successor mid-run`);
      this.name = 'ChunkClaimLostError';
    }
  }
  return {
    // Real, not a constant `true`: the resume's refusal to finish a file in a second vector space
    // (#2766) turns entirely on this predicate rejecting a model id that has left the supported
    // enum, and a stubbed-true version would make every one of those tests assert against itself.
    isSupportedEmbeddingModel: actual.isSupportedEmbeddingModel,
    // Real: the unsupported-format verdict is made entirely of these two.
    isSupportedFabFileMimeType: actual.isSupportedFabFileMimeType,
    isMediaOnlyMimeType: actual.isMediaOnlyMimeType,
    DATA_LAKE_VECTORIZE_CHUNK_BATCH_SIZE_DEFAULT: 50,
    ChunkClaimLostError,
    // Real: the mid-run-deletion branch must recognise the class prepare actually throws.
    NotFoundError: actual.NotFoundError,
    // Mirrors the REAL dual-check in errors.ts exactly (not just re-declaring the class) - an
    // `instanceof`-only mock here would make F2's regression test below tautological, the same gap
    // the real bug would hide behind.
    isChunkClaimLostError: (err: unknown): boolean =>
      Boolean(err && (err instanceof ChunkClaimLostError || (err as Error).name === 'ChunkClaimLostError')),
    // Real, for the same reason as the note above: the handler imports this vocabulary straight
    // from common (so producers outside apps/client can stamp a haltable message), and
    // the payload schema's fail-soft `origin` plus the halt rule are what the kill-switch tests
    // below exercise - a stub would make them assert against themselves.
    WORK_ORIGINS: actual.WORK_ORIGINS,
    WorkOriginSchema: actual.WorkOriginSchema,
    CONVERGENCE_ORIGIN: actual.CONVERGENCE_ORIGIN,
    provenancePayloadShape: actual.provenancePayloadShape,
    shouldHaltConvergence: actual.shouldHaltConvergence,
    // Real: the password-protected verdict must recognise the exception shape pdf.js throws.
    isPasswordProtectedPdfError: actual.isPasswordProtectedPdfError,
    PASSWORD_PROTECTED_PDF_MESSAGE: actual.PASSWORD_PROTECTED_PDF_MESSAGE,
  };
});
vi.mock('@bike4mind/utils', () => ({ BadRequestError: class BadRequestError extends Error {} }));
vi.mock('@bike4mind/fab-pipeline', () => ({
  FabFileChunkSearchIndex: { deleteByFabFileId: vi.fn() },
  effectiveChunkTokenLimit: vi.fn(() => 512),
}));
vi.mock('@bike4mind/db-core', () => ({ selfHostOpenSearchEnabled: h.selfHostOpenSearchEnabled }));
vi.mock('sst', () => ({
  Resource: new Proxy({}, { get: () => new Proxy({}, { get: () => 'mock' }) }),
}));

const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), updateMetadata: vi.fn() } as never;

import { FAB_FILE_CHUNK_MAX_RECEIVE_COUNT } from '@bike4mind/server-utils/utils/sqsDelivery';
import { PASSWORD_PROTECTED_PDF_MESSAGE } from '@bike4mind/common';
import { dispatch } from './fabFileChunk';
import { ChunkClaimLostError, NotFoundError } from '@bike4mind/common';

const makeEvent = (body: Record<string, unknown>) => ({ Records: [{ body: JSON.stringify(body) }] }) as never;
const payload = { fabFileId: 'ff1', userId: 'u1' };
const CHUNK_ERR = 'Invalid PDF structure';

describe('fabFileChunk handler - chunk-failure surfacing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    h.markFailedIfNotAlready.mockResolvedValue(true);
    h.incrementCounters.mockResolvedValue({
      failedFiles: 1,
      processingFailedFiles: 1,
      vectorizedFiles: 0,
      totalFiles: 3,
    });
    h.completedBatchStatus.mockReturnValue(undefined);
    h.chunkFabfile.mockRejectedValue(new Error(CHUNK_ERR));
  });

  it('persists a per-file error, marks the file failed in its batch, and re-throws', async () => {
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', CHUNK_ERR);
    expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', CHUNK_ERR);
    // One atomic call for both counters, so a crash between two sequential $inc writes can
    // never misclassify a processing failure as an upload one (#1412).
    expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
    expect(h.sendToClient).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ failedFiles: 1, processingFailedFiles: 1 })
    );
    // Batch id is attached to log metadata for a data-lake file (incident triage).
    expect(mockLogger.updateMetadata).toHaveBeenCalledWith({ batchId: 'batch-1' });
  });

  it('does not double-count the batch failure on redelivery (markFailedIfNotAlready=false)', async () => {
    h.markFailedIfNotAlready.mockResolvedValue(false);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', CHUNK_ERR);
    expect(h.incrementCounters).not.toHaveBeenCalled();
    expect(h.updateFileStatus).not.toHaveBeenCalled();
  });

  it('still surfaces the per-file error when the file has no batch', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1' });
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', CHUNK_ERR);
    expect(h.incrementCounters).not.toHaveBeenCalled();
    // No batch -> no batchId in log metadata.
    expect(mockLogger.updateMetadata).not.toHaveBeenCalledWith({ batchId: 'batch-1' });
  });

  it('acquires the lease (isChunking true + chunkClaimedAt) and clears it even when chunking fails', async () => {
    // The self-host safety-net scan uses isChunking to avoid re-enqueuing a file mid-run;
    // it must be cleared on the failure path so the file can be retried/reprocessed.
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    // Acquire is a compare-and-set findOneAndUpdate that stamps chunkClaimedAt (the claim token) so
    // the rescue sweep can reclaim a hard-killed run and a duplicate delivery can be rejected.
    expect(h.fabFileFindOneAndUpdate).toHaveBeenCalledWith(expect.objectContaining({ _id: 'ff1' }), {
      $set: { isChunking: true, chunkClaimedAt: expect.any(Date) },
    });
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { isChunking: false } }
    );
    // IDENTITY, not shape. expect.any(Date) above passes for a fresh `new Date()` in the release,
    // which would silently match nothing in production and cascade one takeover into a third worker
    // (the round-8 P2 (4)). toBe, not toEqual: two Dates in the same millisecond compare equal, and
    // that is exactly the clock-flakiness removed elsewhere in this branch.
    const [, claimUpdate] = h.fabFileFindOneAndUpdate.mock.calls[0];
    const [releaseQuery] = h.fabFileUpdateOne.mock.calls[0];
    expect(releaseQuery.chunkClaimedAt).toBe(claimUpdate.$set.chunkClaimedAt);
  });
});

describe('fabFileChunk handler - retry gating (#1412)', () => {
  // The gate's own attempt-counting/heartbeat behavior is unit-tested directly against
  // deferFailureIfRetryable in dataLakeBatchProgress.test.ts; here we only need to prove the
  // handler wires it correctly: defer -> rethrow with nothing accounted, no-defer -> account
  // exactly like before this fix existed.
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    h.markFailedIfNotAlready.mockResolvedValue(true);
    h.incrementCounters.mockResolvedValue({
      failedFiles: 1,
      processingFailedFiles: 1,
      vectorizedFiles: 0,
      totalFiles: 3,
    });
    h.completedBatchStatus.mockReturnValue(undefined);
    h.chunkFabfile.mockRejectedValue(new Error(CHUNK_ERR));
  });

  it('when deferred (non-final attempt), rethrows with no batch/file accounting', async () => {
    h.deferFailureIfRetryable.mockResolvedValue(true);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.deferFailureIfRetryable).toHaveBeenCalledWith(expect.anything(), FAB_FILE_CHUNK_MAX_RECEIVE_COUNT, {
      fabFileId: 'ff1',
      batchId: 'batch-1',
      action: 'Chunking',
      errorMessage: CHUNK_ERR,
      logger: mockLogger,
    });
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.updateFileStatus).not.toHaveBeenCalled();
    expect(h.incrementCounters).not.toHaveBeenCalled();
    expect(h.finalizeBatchIfComplete).not.toHaveBeenCalled();
    expect(h.sendToClient).not.toHaveBeenCalled();
  });

  it('still clears isChunking when deferred', async () => {
    h.deferFailureIfRetryable.mockResolvedValue(true);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { isChunking: false } }
    );
  });

  it('when not deferred (final attempt), accounts the failure into both counters atomically', async () => {
    h.deferFailureIfRetryable.mockResolvedValue(false);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', CHUNK_ERR);
    expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', CHUNK_ERR);
    expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
  });

  it('a deferred failure followed by a successful retry never touches failedFiles', async () => {
    h.deferFailureIfRetryable.mockResolvedValue(true);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.incrementCounters).not.toHaveBeenCalled();

    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    h.claimFileStatus.mockResolvedValue(true);
    h.incrementCounter.mockResolvedValue({ chunkedFiles: 1, failedFiles: 0, totalFiles: 1 });

    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['uploaded', 'pending'], 'chunking');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'chunkedFiles');
    expect(h.incrementCounters).not.toHaveBeenCalled();
  });
});

describe('fabFileChunk handler - password-protected PDF', () => {
  // The shape pdf.js (through unpdf) throws: an Error named PasswordException carrying a
  // PasswordResponses code (1 = NEED_PASSWORD).
  const passwordException = () => Object.assign(new Error('No password given'), { name: 'PasswordException', code: 1 });

  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    h.markFailedIfNotAlready.mockResolvedValue(true);
    h.incrementCounters.mockResolvedValue({
      failedFiles: 1,
      processingFailedFiles: 1,
      vectorizedFiles: 0,
      totalFiles: 3,
    });
    h.completedBatchStatus.mockReturnValue(undefined);
    // A non-final delivery: an ordinary failure here would defer and rethrow.
    h.deferFailureIfRetryable.mockResolvedValue(true);
    h.chunkFabfile.mockRejectedValue(passwordException());
  });

  it('fails the file on the first delivery with the user-facing message, warns, and does not throw', async () => {
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', PASSWORD_PROTECTED_PDF_MESSAGE);
    expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', PASSWORD_PROTECTED_PDF_MESSAGE);
    expect(h.sendToClient).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ chunkStatus: 'failed', failedMessage: PASSWORD_PROTECTED_PDF_MESSAGE })
    );
    const logger = mockLogger as unknown as { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('password-protected'));
    expect(logger.error).not.toHaveBeenCalled();
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { isChunking: false } }
    );
  });

  it('still defers and rethrows an unrelated chunking error', async () => {
    h.chunkFabfile.mockRejectedValue(new Error(CHUNK_ERR));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(CHUNK_ERR);
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
  });
});

describe('fabFileChunk handler - idempotency guard against re-chunking (human review)', () => {
  // chunkFabfile unconditionally deletes then recreates every chunk. Without this guard, a
  // duplicate delivery (a rescue-sweep re-enqueue racing a deferred, non-final failure's own
  // later natural redelivery - see chunkScan.ts) would wipe out and replace chunks a prior
  // successful delivery already created, including any already vectorized.
  beforeEach(() => vi.clearAllMocks());

  it('skips re-chunking a file already marked chunked, without ever calling chunkFabfile', async () => {
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: true });
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.chunkFabfile).not.toHaveBeenCalled();
    // The lease is briefly held then released by the finally, but the destructive re-chunk is skipped.
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { isChunking: false } }
    );
  });

  it('skips re-chunking a file already flagged as producing no extractable text', async () => {
    h.findAccessibleById.mockResolvedValue({
      id: 'ff1',
      batchId: 'batch-1',
      chunked: false,
      noExtractableTextAt: new Date(),
    });
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.chunkFabfile).not.toHaveBeenCalled();
  });

  // The WRITE half of the guard above. Both halves name the same field and nothing checks that they
  // agree: Mongoose `strict` silently drops a $set on a misspelt field, and `buildFabFileChunkScanFilter`
  // then matches `noExtractableTextAt: null` forever, so the rescue sweep re-enqueues the file on every
  // pass. A field-name drift here is invisible in both directions without this.
  it('stamps noExtractableTextAt only while the worker still owns the zero-chunk result', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: false });
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.chunkFabfile.mockResolvedValue([]);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { noExtractableTextAt: expect.any(Date) } }
    );
    // The owner's own note is never named by a pipeline write (#2016).
    for (const [, update] of h.fabFileUpdateOne.mock.calls) {
      expect(JSON.stringify(update)).not.toContain('notes');
    }
  });

  it('still chunks a file that has not been chunked yet', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: false });
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.chunkFabfile.mockResolvedValue([]);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.chunkFabfile).toHaveBeenCalled();
  });
});

describe('fabFileChunk handler - notification failures are non-fatal (human review)', () => {
  // A throw from the chunk-complete push (e.g. a dropped websocket) must not stop the
  // batch claim/increment that follows it in the same handler run - that push is
  // best-effort UI feedback, not part of the accounting this fix depends on.
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    h.claimFileStatus.mockResolvedValue(true);
    h.incrementCounter.mockResolvedValue({ chunkedFiles: 1, failedFiles: 0, totalFiles: 1 });
  });

  it('a rejecting sendToClient does not prevent the batch claim/increment from completing', async () => {
    h.sendToClient.mockRejectedValue(new Error('socket gone'));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.claimFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', ['uploaded', 'pending'], 'chunking');
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'chunkedFiles');
  });
});

describe('fabFileChunk handler - passage target: payload override vs owner-altitude (#1420, #1662)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', userId: 'u1' });
    h.chunkFabfile.mockResolvedValue([]);
    h.resolveScopedSetting.mockResolvedValue({ value: 512, source: 'platform' });
  });

  it('forwards an explicit payload chunkSize as passageTokenTarget, overriding owner-altitude policy', async () => {
    // chunkSize was historically transported and silently dropped (#1420); an explicit value from
    // the UI reprocess door must still reach the service and win over the resolved policy (#1662).
    h.resolveScopedSetting.mockResolvedValue({ value: 512, source: 'owner' });
    await dispatch(makeEvent({ ...payload, chunkSize: '750' }), {} as never, mockLogger);
    expect(h.chunkFabfile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ passageTokenTarget: 750 }),
      expect.anything()
    );
  });

  it('resolves the owner-altitude chunk policy when the payload has no chunkSize (#1662)', async () => {
    // No explicit payload value: the automatic doors now inherit the owner-altitude policy (which
    // falls through to the platform DefaultChunkSize) instead of a hard-coded chunker default.
    h.resolveScopedSetting.mockResolvedValue({ value: 999, source: 'owner' });
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.chunkFabfile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ passageTokenTarget: 999 }),
      expect.anything()
    );
  });
});

describe('fabFileChunk handler - cross-lake chunk-policy conflict (#1662)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', userId: 'u1', tags: [{ name: 'datalake:sales' }] });
    h.resolveScopedSetting.mockResolvedValue({ value: 512, source: 'platform' });
  });

  it('recomputes the conflict with the effective target once the file is chunked', async () => {
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]); // non-empty -> past the zero-chunk early return
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.recomputeFileChunkPolicyConflict).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'ff1', userId: 'u1' }),
      512, // effectiveChunkTokenLimit is mocked to 512
      expect.objectContaining({ embeddingModel: 'text-embedding-3-small' })
    );
  });

  it('does not run the conflict check for a zero-chunk file (nothing to satisfy)', async () => {
    h.chunkFabfile.mockResolvedValue([]); // zero chunks -> early return before the conflict check
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.recomputeFileChunkPolicyConflict).not.toHaveBeenCalled();
  });

  it('a conflict-check failure does not fail the chunk run', async () => {
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    h.recomputeFileChunkPolicyConflict.mockRejectedValue(new Error('lake read failed'));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
  });

  it('logs a report-only quarantine diagnostic naming the door when the member cannot honor a policy (#1679)', async () => {
    // The member came through the Drive connector; recompute reports a conflict against one lake.
    h.findAccessibleById.mockResolvedValue({
      id: 'ff1',
      userId: 'u1',
      tags: [{ name: 'datalake:sales' }],
      sourceType: 'google_drive',
    });
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    h.recomputeFileChunkPolicyConflict.mockResolvedValue({
      effectiveTarget: 512,
      embeddingModel: 'text-embedding-3-small',
      lakes: [{ lakeId: 'l1', name: 'Sales' }],
      detectedAt: new Date(),
    });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    const warned = (mockLogger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => String(c[0]));
    const admissionLine = warned.find(line => line.includes('[admission]'));
    expect(admissionLine).toBeDefined();
    expect(admissionLine).toContain('quarantined');
    expect(admissionLine).toContain('google_drive');
  });

  it('runs the same-identity check with the fingerprint THIS run committed (#2238)', async () => {
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    // The pre-chunk document still carries the PREVIOUS run's hash. Passing that would bucket the
    // group against text the file no longer has.
    h.findAccessibleById.mockResolvedValue({
      id: 'ff1',
      userId: 'u1',
      fileName: 'policy.md',
      relativePath: 'docs/',
      driveFileId: 'd1',
      serverTextHash: 'stale-hash',
      tags: [{ name: 'datalake:sales' }],
    });
    h.prepareFabFileChunks.mockImplementation(async (...args: unknown[]) => ({
      args,
      serverTextHash: 'fresh-hash',
    }));

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.detectAdmissionDuplicates).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'ff1',
        fileName: 'policy.md',
        relativePath: 'docs/',
        driveFileId: 'd1',
        serverTextHash: 'fresh-hash',
      }),
      expect.anything()
    );
  });

  it('a same-identity check failure does not fail the chunk run (#2238)', async () => {
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    h.detectAdmissionDuplicates.mockRejectedValue(new Error('sibling read failed'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
  });

  it('does not run the same-identity check for a zero-chunk file (#2238)', async () => {
    // Nothing was fingerprinted, so a decision recorded now would be stamped over an identity that
    // moves as soon as the file is re-processed.
    h.chunkFabfile.mockResolvedValue([]);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.detectAdmissionDuplicates).not.toHaveBeenCalled();
  });

  it('does not log an admission quarantine when the member honors every applicable policy (#1679)', async () => {
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    h.recomputeFileChunkPolicyConflict.mockResolvedValue(null); // no conflict -> admitted

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    const warned = (mockLogger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => String(c[0]));
    expect(warned.some(line => line.includes('[admission]'))).toBe(false);
  });
});

describe('fabFileChunk handler - self-host OpenSearch searchIndex adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1' });
    h.chunkFabfile.mockResolvedValue([]);
  });

  it('passes the searchIndex adapter when self-host OpenSearch is enabled', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.chunkFabfile).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ searchIndex: expect.objectContaining({ deleteByFabFileId: expect.any(Function) }) })
    );
  });

  it('omits the searchIndex adapter when self-host OpenSearch is disabled', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(false);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.chunkFabfile).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ searchIndex: undefined })
    );
  });
});

describe('fabFileChunk handler - convergence kill switch (#1676)', () => {
  const convergencePayload = { ...payload, origin: 'convergence' as const };
  const switchOn = async (key: string) => (key === 'PauseLakeConvergence' ? true : 'text-embedding-3-small');
  const switchOff = async (key: string) => (key === 'PauseLakeConvergence' ? false : 'text-embedding-3-small');

  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockImplementation(switchOff);
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: false });
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
    h.claimFileStatus.mockResolvedValue(false);
    // Non-halt cases run the claim-lease acquire first; give it a winning CAS so they proceed.
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
  });

  it('halts a convergence message when the switch is on, before any file work', async () => {
    h.getSettingsValue.mockImplementation(switchOn);

    await dispatch(makeEvent(convergencePayload), {} as never, mockLogger);

    // Gated before the fabFile load, the chunk, and the isChunking claim; nothing fans out.
    expect(h.findAccessibleById).not.toHaveBeenCalled();
    expect(h.chunkFabfile).not.toHaveBeenCalled();
    expect(h.fabFileFindOneAndUpdate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('never halts user work (origin absent) even when the switch is on', async () => {
    h.getSettingsValue.mockImplementation(switchOn);

    await dispatch(makeEvent(payload), {} as never, mockLogger); // no origin -> user

    expect(h.chunkFabfile).toHaveBeenCalled();
  });

  it('forwards origin + lakeId into the vectorize fan-out so the switch still bites downstream', async () => {
    h.chunkFabfile.mockResolvedValue([{ id: 'chunk-1' }]);

    await dispatch(makeEvent({ ...convergencePayload, lakeId: 'lake-9' }), {} as never, mockLogger);

    // EXACT shape, not objectContaining: the scope is the whole point of this message, and an
    // objectContaining passes just as happily against a body that dropped a field it was not asked
    // about. A silently dropped lakeId is how the rescue sweep resolved the pause platform-only for
    // two releases (#2157), so the shape is pinned whole.
    expect(h.sendToQueue).toHaveBeenCalledWith(expect.anything(), {
      fabFileId: 'ff1',
      chunkIds: ['chunk-1'],
      userId: 'u1',
      embeddingModel: 'text-embedding-3-small',
      batchSize: 1,
      origin: 'convergence',
      lakeId: 'lake-9',
    });
  });
});

describe('fabFileChunk handler - single-run claim (human review)', () => {
  // chunkFabfile's deleteManyByFabFileId is destructive, so at most one worker may run it per file.
  // This compare-and-set is the ONLY mutual exclusion in the chunk path - producers just reset and
  // enqueue - so these assert the query shape. The behaviour they cannot see (that a real document
  // actually satisfies the query a producer leaves behind) is covered against a real DB in
  // packages/database/src/__tests__/fabFileRebuildPassages.test.ts; three review rounds shipped a
  // broken handoff green precisely because findOneAndUpdate is mocked here.
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: false });
    h.chunkFabfile.mockResolvedValue([]);
  });

  it('claims a free-or-stale file and stamps chunkClaimedAt', async () => {
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    const [query, update] = h.fabFileFindOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      { $set: Record<string, unknown> },
    ];
    expect(query._id).toBe('ff1');
    // Three arms: free, stale claim, null-stamp backfill - mirroring buildFabFileChunkScanFilter so
    // the sweep and the worker agree on what "in flight" means.
    expect((query.$or as unknown[]).length).toBe(3);
    expect(update.$set).toMatchObject({ isChunking: true });
    expect(update.$set.chunkClaimedAt).toBeInstanceOf(Date);
    expect(h.chunkFabfile).toHaveBeenCalled();
  });

  it('every delivery presents the same claim - there is no producer token to carry', async () => {
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
    const evt = makeEvent(payload);

    await dispatch(evt, {} as never, mockLogger); // attempt 1
    await dispatch(evt, {} as never, mockLogger); // attempt 2: SQS redelivery of the SAME message

    const calls = h.fabFileFindOneAndUpdate.mock.calls as [Record<string, unknown>][];
    expect(calls).toHaveLength(2);
    // Assert the SHAPE, not deep equality: the stale arm embeds `new Date()` per dispatch, so two
    // attempts are only byte-identical when they land in the same millisecond. Deep-equality here
    // passed locally and on two CI runs before failing on a slower one - a clock-dependent test,
    // which is the thing it was supposed to be proving does NOT matter.
    for (const [query] of calls) {
      expect(query._id).toBe('ff1');
      expect(query.$or).toHaveLength(3); // free / stale / null-stamp - same arms every delivery
      // Closes the class, not just the one name: toHaveLength counts arms inside the $or and says
      // nothing about extra conjuncts beside it, so a token reintroduced as leaseId or
      // chunkClaimToken would pass a not.toHaveProperty('chunkLeaseId') check.
      expect(Object.keys(query).sort()).toEqual(['$or', '_id']);
    }
    // The retry genuinely re-runs: exclusion is the live isChunking state, not a token the first
    // attempt consumed, so nothing about attempt 1 can silently disqualify attempt 2.
    expect(h.chunkFabfile).toHaveBeenCalledTimes(2);
  });

  it('a duplicate delivery (lost CAS) skips chunking AND does not clear the winner isChunking', async () => {
    h.fabFileFindOneAndUpdate.mockResolvedValue(null); // another worker holds the claim
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.chunkFabfile).not.toHaveBeenCalled();
    // Critically: the finally must NOT run for a delivery that never won the claim, or it would
    // release the ACTUAL owner's claim mid-run.
    expect(h.fabFileUpdateOne).not.toHaveBeenCalled();
  });

  it("threads this run's claimed chunkClaimedAt stamp into chunkFabfile", async () => {
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    const [, claimUpdate] = h.fabFileFindOneAndUpdate.mock.calls[0];
    expect(h.chunkFabfile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ chunkClaimedAt: claimUpdate.$set.chunkClaimedAt }),
      expect.anything()
    );
  });
});

describe('fabFileChunk handler - stale-claim takeover mid-run (#1802 Phase 2)', () => {
  // chunkFabfile's guarded-write ownership check throws ChunkClaimLostError when a successor has
  // already taken over this file's claim. This must be treated as a benign no-op - not a failure,
  // not a retry, not DLQ-bound - since the successor is the one actually finishing the file.
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
    h.chunkFabfile.mockRejectedValue(new ChunkClaimLostError('ff1'));
  });

  it('resolves successfully instead of rejecting', async () => {
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
  });

  it('does not defer/retry, mark the file failed, or touch batch failure accounting', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.updateFileStatus).not.toHaveBeenCalled();
    expect(h.incrementCounters).not.toHaveBeenCalled();
  });

  it('does not dispatch vectorize work or batch-progress notifications for this stale run', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.sendToQueue).not.toHaveBeenCalled();
    expect(h.claimFileStatus).not.toHaveBeenCalled();
  });

  it("still releases this run's own claim stamp in the finally (a safe no-op since the successor already re-stamped it)", async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { isChunking: false } }
    );
  });

  it("logs at WARN, not INFO - a swallow path per queueHandlers/utils.ts's own documented contract", async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    // Pins the actual wording this PR changed, not just "chunk claim lost" - that substring is
    // also present in the OLD (pre-fix) message, so asserting only it would still pass against a
    // full revert of the reword (round-2 PR review finding, verified: reverting to the old string
    // keeps this test green unless the "or the file was removed" clause is also asserted).
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('or the file was removed'));
    expect(mockLogger.log).not.toHaveBeenCalledWith(expect.stringContaining('chunk claim lost'));
  });

  // Regression guard for the cross-package instanceof gap: a rejection that is NOT an instance of
  // this test file's own mocked ChunkClaimLostError class - only carrying the same `.name` - must
  // still be treated as the benign no-op, exactly as it would be if @bike4mind/common were ever
  // resolved as two distinct module realms in production. An instanceof-only check fails this.
  it('still treats a same-named-but-different-realm error as the benign no-op', async () => {
    h.chunkFabfile.mockRejectedValue(Object.assign(new Error('cross-realm'), { name: 'ChunkClaimLostError' }));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
  });
});

describe('fabFileChunk handler - file deleted mid-run', () => {
  // The owner deletes the file after the pre-flight read but before prepare re-reads it, so prepare
  // throws a not-found. No retry can bring the file back: acknowledge, warn once, account nothing.
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
    h.findAccessibleById.mockResolvedValueOnce({ id: 'ff1', batchId: 'batch-1' }).mockResolvedValue(null);
    h.chunkFabfile.mockRejectedValue(new NotFoundError('FabFile not found'));
  });

  it('acknowledges the message without deferring, accounting a failure or dispatching work', async () => {
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.incrementCounters).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('warns once and still releases the claim', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('removed while it was being chunked'));
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { isChunking: false } }
    );
  });

  it('treats a same-named not-found from another module realm the same way', async () => {
    h.chunkFabfile.mockRejectedValue(Object.assign(new Error('FabFile not found'), { name: 'NotFoundError' }));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
  });

  it('keeps the ordinary failure path when the file is still there', async () => {
    h.findAccessibleById.mockReset().mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('FabFile not found');
    expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('removed while it was being chunked'));
  });

  it('keeps the ordinary failure path when the confirmation read fails', async () => {
    h.findAccessibleById
      .mockReset()
      .mockResolvedValueOnce({ id: 'ff1', batchId: 'batch-1' })
      .mockRejectedValue(new Error('connection reset'));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('FabFile not found');
  });

  it('does not re-read for an error that is not a not-found', async () => {
    h.chunkFabfile.mockRejectedValue(new Error('Invalid PDF structure'));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('Invalid PDF structure');
    expect(h.findAccessibleById).toHaveBeenCalledTimes(1);
  });
});

// #1681 constraint 3: the S3 fetch and the tokenization must NOT run inside the Mongo transaction.
// Under the old shape a member too large to finish inside the transaction lifetime aborted with a
// code `withTransaction` classifies as transient, so the download and tokenization were redone up
// to `maxRetries` more times before failing deterministically - and convergence sweeps the largest
// documents FIRST. The invariant is about execution CONTEXT, which no assertion on the chunker's
// arguments can see, so this observes the transaction boundary directly.
describe('fabFileChunk handler - chunk computation runs outside the transaction (#1681)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: false });
    h.chunkFabfile.mockResolvedValue([{ id: 'c1' }]);
  });

  it('prepares (fetch + tokenize) outside the transaction and commits (writes) inside it', async () => {
    const contexts: { phase: string; insideTransaction: boolean }[] = [];
    h.prepareFabFileChunks.mockImplementation(async (...args: unknown[]) => {
      contexts.push({ phase: 'prepare', insideTransaction: h.transactionDepth.current > 0 });
      return { args };
    });
    h.commitFabFileChunks.mockImplementation(async () => {
      contexts.push({ phase: 'commit', insideTransaction: h.transactionDepth.current > 0 });
      return [{ id: 'c1' }];
    });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(contexts).toEqual([
      { phase: 'prepare', insideTransaction: false },
      { phase: 'commit', insideTransaction: true },
    ]);
  });

  // A long prepare can outlast the database connection. Recovering it inside the commit's own
  // transaction retries the writes alone instead of failing the delivery and redoing the prepare.
  it('asks the commit transaction to recover a lost connection', async () => {
    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.prepareFabFileChunks).toHaveBeenCalledTimes(1);
    expect(h.withTransaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ retryOnConnectionLoss: true })
    );
  });

  // A prepare-phase throw is no longer wrapped by withTransaction, so it reaches a DIFFERENT catch
  // site than it used to. It must still land on the same failure accounting - otherwise a corrupt
  // PDF would stop being marked failed and would sit at chunkCount:0 with no error, the exact
  // silently-stuck state that accounting exists to prevent.
  it('routes a prepare-phase failure through the same failure accounting', async () => {
    h.deferFailureIfRetryable.mockResolvedValue(false);
    h.prepareFabFileChunks.mockRejectedValue(new Error('corrupt pdf'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('corrupt pdf');
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', 'corrupt pdf');
  });

  describe('when the stored object is missing', () => {
    const noSuchKey = Object.assign(new Error('gone'), { name: 'NoSuchKey' });

    beforeEach(() => {
      h.deferFailureIfRetryable.mockResolvedValue(false);
      h.prepareFabFileChunks.mockRejectedValue(noSuchKey);
    });

    it('stamps no error on a file an edit moved to a new key, and rethrows for a retry', async () => {
      h.findAccessibleById
        .mockResolvedValueOnce({ id: 'ff1', filePath: 'old' })
        .mockResolvedValueOnce({ id: 'ff1', filePath: 'new' });

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('gone');
      expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    });

    it('still fails a file whose key did not move', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', filePath: 'old' });

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('gone');
      expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', 'gone');
    });

    it('still fails the file when the re-read itself fails', async () => {
      h.findAccessibleById
        .mockResolvedValueOnce({ id: 'ff1', filePath: 'old' })
        .mockRejectedValueOnce(new Error('db down'));

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('gone');
      expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', 'gone');
    });
  });

  // Same reasoning for the benign arm: a claim lost during prepare must stay a no-op.
  it('still treats a prepare-phase lost claim as the benign no-op', async () => {
    h.prepareFabFileChunks.mockRejectedValue(new ChunkClaimLostError('ff1'));

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
  });
});

// The kill switch's producer-side check refuses a run while the switch is already ON, so this is
// the case that reaches here: the switch was flipped WHILE a wave was in flight, which is the
// switch's whole purpose. By now the producer has already deleted these files' passages.
describe('fabFileChunk handler - convergence kill switch', () => {
  const convergencePayload = { fabFileId: 'ff1', userId: 'u1', origin: 'convergence', lakeId: undefined };

  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockImplementation(async (key: string) =>
      key === 'PauseLakeConvergence' ? true : 'text-embedding-3-small'
    );
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
  });

  it('drops the message without chunking when the switch is on', async () => {
    await expect(dispatch(makeEvent(convergencePayload), {} as never, mockLogger)).resolves.toBeUndefined();

    expect(h.prepareFabFileChunks).not.toHaveBeenCalled();
    expect(h.fabFileFindOneAndUpdate).not.toHaveBeenCalled();
  });

  // Without this the file sits at chunkCount:0 with no error - a shape indistinguishable from an
  // image or a pending upload, which is how QA's stranded document fell out of health's denominator,
  // out of the convergence plan and past the retrieval withhold all at once.
  //
  // Delegated to `markConvergencePaused` rather than written inline, because WHICH chunk-arm reason
  // is right depends on `chunkRebuildRequestedAt`, which the same write clears - so the choice, the
  // clear and the redelivery guard all have to happen in one statement. That is only observable
  // against a real server; see FabFileModel.markConvergencePaused.test.ts. All this pins is that the
  // handler routes through it, and passes the file it was handed.
  it('marks the file paused through the repository method that decides the reason', async () => {
    await dispatch(makeEvent(convergencePayload), {} as never, mockLogger);

    expect(h.markConvergencePaused).toHaveBeenCalledWith('ff1');
    expect(h.fabFileUpdate).not.toHaveBeenCalled();
  });

  // A transient failure must not cost the marker, so the write is retried in-process before the
  // delivery is failed. This pins that the retry is what handles the realistic case.
  it('retries the marker write and acks once it succeeds', async () => {
    h.markConvergencePaused.mockRejectedValueOnce(new Error('pool timeout')).mockResolvedValueOnce(undefined);

    await expect(dispatch(makeEvent(convergencePayload), {} as never, mockLogger)).resolves.toBeUndefined();
    expect(h.markConvergencePaused).toHaveBeenCalledTimes(2);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  // This assertion used to be `resolves.toBeUndefined()`, on the reasoning that failing the delivery
  // would "only retry it against a switch that is still on". That does not hold: fabFileChunkQueue
  // sets `dlq: { retry: 3 }`, so the message cannot spin - it is retried at most three times and then
  // lands in fabFileChunkQueueDLQ, which alarms and is replayable. Acking instead strands the file
  // invisibly with its passages already deleted and NOTHING left to retry it, which is strictly
  // worse. A redelivery is also idempotent here: this branch has done nothing destructive, and if the
  // switch has since gone off the redelivery rebuilds the file for real.
  it('fails the delivery when the marker write keeps failing, so SQS retries instead of stranding it', async () => {
    h.markConvergencePaused.mockRejectedValue(new Error('mongo down'));

    await expect(dispatch(makeEvent(convergencePayload), {} as never, mockLogger)).rejects.toThrow('mongo down');
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('could not mark ff1'));
    // Still no destructive work, which is what makes the redelivery safe.
    expect(h.prepareFabFileChunks).not.toHaveBeenCalled();
    expect(h.fabFileFindOneAndUpdate).not.toHaveBeenCalled();
  });

  // A customer upload carries no origin and must never be halted - and must not be marked either.
  it('never touches a user upload', async () => {
    h.chunkFabfile.mockResolvedValue([]);

    await dispatch(makeEvent({ fabFileId: 'ff1', userId: 'u1' }), {} as never, mockLogger);

    expect(h.markConvergencePaused).not.toHaveBeenCalled();
  });
});
describe('fabFileChunk handler - a failed vectorize enqueue must not strand the file', () => {
  // The chunk rows and `chunked: true` are already committed when the fan-out runs, so a bare
  // rejection there used to leave a file with chunks, zero vectors and no error: the idempotency
  // guard skipped every redelivery and the un-chunked rescue sweep could not select it
  // (chunkCount: 0). The failure must be recorded AND the hand-off must stay retryable.
  const ENQUEUE_ERR = 'SQS throttled';
  const chunks = Array.from({ length: 3 }, (_, i) => ({ id: `c${i}` }));
  const markerWrite = { $set: { vectorizeEnqueueFailedAt: expect.any(Date) } };

  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1' });
    h.chunkFabfile.mockResolvedValue(chunks);
    // vi.clearAllMocks() clears calls but keeps implementations, so restore the prepare/commit
    // passthrough an earlier describe left rejecting - these tests drive `chunkFabfile` alone.
    h.prepareFabFileChunks.mockImplementation(async () => ({ args: [] }));
    h.commitFabFileChunks.mockImplementation(async () => h.chunkFabfile());
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1' });
    h.claimFileStatus.mockResolvedValue(true);
    h.incrementCounter.mockResolvedValue({ chunkedFiles: 1, failedFiles: 0, totalFiles: 1 });
    h.markFailedIfNotAlready.mockResolvedValue(true);
    h.incrementCounters.mockResolvedValue({ failedFiles: 1, processingFailedFiles: 1, totalFiles: 3 });
    h.completedBatchStatus.mockReturnValue(undefined);
    h.deferFailureIfRetryable.mockResolvedValue(false);
    h.findVectorlessChunkIds.mockResolvedValue([]);
    // Restored for the same reason as the passthroughs above: these carry a per-test value and
    // clearAllMocks would otherwise leak one test's committed-space evidence into the next.
    h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([]);
    h.countUnlabeledVectorChunksByFabFileId.mockResolvedValue(0);
    h.sendToQueue.mockResolvedValue(undefined);
    h.reopenFinalizedWithErrors.mockResolvedValue(null);
    h.markFailureCounted.mockResolvedValue(undefined);
    h.revertFileFailure.mockResolvedValue({ failedFiles: 0, processingFailedFiles: 0, vectorizedFiles: 1 });
  });

  it('stamps the file, records the failure and rethrows when the fan-out fails', async () => {
    h.sendToQueue.mockRejectedValue(new Error(ENQUEUE_ERR));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(ENQUEUE_ERR);
    // The stamp is what makes the state findable at all (buildStrandedVectorizeScanFilter).
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith({ _id: 'ff1' }, markerWrite);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', expect.stringContaining(ENQUEUE_ERR));
    expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
    // Per-entry, because revertFileFailure decides per-entry whether to hand the counters back.
    expect(h.markFailureCounted).toHaveBeenCalledWith('batch-1', 'ff1', true);
  });

  it('leaves the entry uncounted when the guarded counter write was swallowed', async () => {
    h.sendToQueue.mockRejectedValue(new Error(ENQUEUE_ERR));
    h.incrementCounters.mockResolvedValue(null); // batch already terminal - the $inc is guarded
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(ENQUEUE_ERR);
    // updateFileStatus already stamped failureCounted: false with the status, so the raise to
    // true must NOT fire for an $inc that never landed.
    expect(h.markFailureCounted).not.toHaveBeenCalled();
  });

  it('still finalizes and pushes progress when the advisory failureCounted raise throws', async () => {
    h.sendToQueue.mockRejectedValue(new Error(ENQUEUE_ERR));
    h.markFailureCounted.mockRejectedValue(new Error('write lost'));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(ENQUEUE_ERR);
    expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
    expect(h.sendToClient).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ action: 'data_lake_batch_progress' })
    );
  });

  it('leaves file and batch state untouched on a non-final attempt, but still stamps it', async () => {
    h.sendToQueue.mockRejectedValue(new Error(ENQUEUE_ERR));
    h.deferFailureIfRetryable.mockResolvedValue(true);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(ENQUEUE_ERR);
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.incrementCounters).not.toHaveBeenCalled();
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith({ _id: 'ff1' }, markerWrite);
  });

  it('resumes the fan-out for un-vectorized chunks on redelivery, without re-chunking', async () => {
    h.findAccessibleById.mockResolvedValue({
      id: 'ff1',
      batchId: 'batch-1',
      chunked: true,
      chunkCount: 3,
      embeddingModel: 'text-embedding-3-small',
      vectorizeEnqueueFailedAt: new Date(),
    });
    h.findVectorlessChunkIds.mockResolvedValue(['c0', 'c1', 'c2']);

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.chunkFabfile).not.toHaveBeenCalled();
    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
    expect(h.sendToQueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        fabFileId: 'ff1',
        chunkIds: ['c0', 'c1', 'c2'],
        embeddingModel: 'text-embedding-3-small',
      })
    );
    // Recovered: the stamp is dropped so the rescue sweep stops selecting the file.
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith({ _id: 'ff1' }, { $unset: { vectorizeEnqueueFailedAt: 1 } });
  });

  it('ignores an owner Retry whose claim was cleared or replaced before delivery', async () => {
    const attemptedAt = new Date();
    h.fabFileFindOneAndUpdate.mockResolvedValueOnce(null);

    await dispatch(makeEvent({ ...payload, retryAttemptedAt: attemptedAt.getTime() }), {} as never, mockLogger);

    expect(h.fabFileFindOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ vectorizeRepairAttemptedAt: attemptedAt, chunkCount: { $gt: 0 } }),
      expect.anything()
    );
    expect(h.findVectorlessChunkIds).not.toHaveBeenCalled();
    expect(h.chunkFabfile).not.toHaveBeenCalled();
  });

  it.each([
    { repair: false, enforceSpendWindow: false },
    { repair: true, enforceSpendWindow: true },
  ])('preserves Retry policy %o when resuming a legacy row without the chunked flag', async policy => {
    const attemptedAt = new Date();
    h.findAccessibleById.mockResolvedValue({
      id: 'ff1',
      chunkCount: 3,
      vectorizeRepairAttemptedAt: attemptedAt,
    });
    h.findVectorlessChunkIds.mockResolvedValue(['c2']);

    await dispatch(
      makeEvent({ ...payload, ...policy, retryAttemptedAt: attemptedAt.getTime() }),
      {} as never,
      mockLogger
    );

    expect(h.chunkFabfile).not.toHaveBeenCalled();
    expect(h.sendToQueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ...policy, chunkIds: ['c2'] }));
  });

  it('re-sends only the chunks that still lack a vector', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, chunkCount: 3 });
    h.findVectorlessChunkIds.mockResolvedValue(['c2']);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.sendToQueue).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ chunkIds: ['c2'] }));
  });

  it('forwards the provenance of the resuming message so the kill switch still bites downstream', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, chunkCount: 1 });
    h.findVectorlessChunkIds.mockResolvedValue(['c0']);
    await dispatch(makeEvent({ ...payload, origin: 'convergence', lakeId: 'lake-9' }), {} as never, mockLogger);
    expect(h.sendToQueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ origin: 'convergence', lakeId: 'lake-9' })
    );
  });

  it('clears the error it wrote itself when the resume succeeds', async () => {
    h.findAccessibleById.mockResolvedValue({
      id: 'ff1',
      chunked: true,
      error: 'Could not hand off for vector indexing: SQS throttled',
    });
    h.findVectorlessChunkIds.mockResolvedValue(['c0']);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
      { _id: 'ff1' },
      { $unset: { vectorizeEnqueueFailedAt: 1 }, $set: { error: null } }
    );
  });

  it('never clears an error it does not own (a real chunking failure survives the resume)', async () => {
    h.findAccessibleById.mockResolvedValue({
      id: 'ff1',
      chunked: true,
      error: 'Invalid PDF structure',
      vectorizeEnqueueFailedAt: new Date(),
    });
    h.findVectorlessChunkIds.mockResolvedValue(['c0']);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith({ _id: 'ff1' }, { $unset: { vectorizeEnqueueFailedAt: 1 } });
  });

  it('sends nothing for an already fully vectorized file, and skips the marker writes', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, chunkCount: 3 });
    h.findVectorlessChunkIds.mockResolvedValue([]);
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.sendToQueue).not.toHaveBeenCalled();
    // The claim release in the finally is the only write; neither marker write may happen.
    expect(h.fabFileUpdateOne).not.toHaveBeenCalledWith({ _id: 'ff1' }, markerWrite);
    expect(h.fabFileUpdateOne).not.toHaveBeenCalledWith(
      { _id: 'ff1' },
      expect.objectContaining({ $unset: { vectorizeEnqueueFailedAt: 1 } })
    );
  });

  it('a failed resume re-stamps and rethrows, so the file stays rescuable', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: true });
    h.findVectorlessChunkIds.mockResolvedValue(['c0']);
    h.sendToQueue.mockRejectedValue(new Error(ENQUEUE_ERR));
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(ENQUEUE_ERR);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith({ _id: 'ff1' }, markerWrite);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', expect.stringContaining(ENQUEUE_ERR));
  });

  // #2766. The resume used to fall back to the deployment default whenever the file's own label was
  // absent or no longer in the supported enum. On a PARTIALLY vectorized file that finishes the
  // remaining chunks in a different space than the ones already embedded - one file, two spaces, no
  // error - and the widths need not even differ (ada-002 and 3-small are both 1536), so nothing
  // downstream can separate the two populations. The space the file is already committed to comes
  // from the CHUNK labels (what the vectors are in), never the file label (what a pass intended).
  describe('never finishes a partially-vectorized file in a second embedding space', () => {
    const RETIRED = 'text-embedding-retired-001'; // not in SupportedEmbeddingModelSchema
    const stranded = {
      id: 'ff1',
      batchId: 'batch-1',
      chunked: true,
      error: 'Could not hand off for vector indexing: SQS throttled',
      vectorizeEnqueueFailedAt: new Date(),
    };

    beforeEach(() => {
      h.findVectorlessChunkIds.mockResolvedValue(['c2']);
      h.deferFailureIfRetryable.mockResolvedValue(false); // final attempt, so the refusal is accounted
    });

    it('embeds the rest in the space the existing vectors are in, not the file label', async () => {
      // The pass INTENDED voyage-3 but the vectors landed in ada-002 (keyless fallback resolves its
      // own model per message). The new vectors have to sit beside the ones that exist.
      //
      // The committed space is deliberately neither the file label NOR the deployment default
      // (text-embedding-3-small): with it equal to the default, "resume in the default" - the exact
      // bug this guard exists to stop - is indistinguishable from "resume in the committed space".
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, embeddingModel: 'voyage-3' });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue(['text-embedding-ada-002']);

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ embeddingModel: 'text-embedding-ada-002' })
      );
    });

    // The other half of the same precedence, and the arm that used to be silent: unlabeled vectors
    // BESIDE a declared space. The declared space still wins (it is the only hard evidence, and the
    // largest population the remaining chunks can join), but the file may already be split and this
    // resume cannot tell - so it reports, on the same bar as the `unrecorded` arm below.
    it('resumes in the declared space but warns when unlabeled vectors sit beside it', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, embeddingModel: 'voyage-3' });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue(['text-embedding-ada-002']);
      h.countUnlabeledVectorChunksByFabFileId.mockResolvedValue(2);

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ embeddingModel: 'text-embedding-ada-002' })
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('no recorded space'));
    });

    it('still refuses a retired declared space when unlabeled vectors sit beside it', async () => {
      // The warning must not become a way around the refusal, and must not claim a resume that is
      // not happening.
      h.findAccessibleById.mockResolvedValue({ ...stranded, embeddingModel: RETIRED });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.countUnlabeledVectorChunksByFabFileId.mockResolvedValue(2);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('resuming in'));
    });

    it('refuses when the space its vectors are in has left the supported models', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, embeddingModel: RETIRED });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', expect.stringContaining('Reprocess'));
      // The ids and the operator's repair go to the log, never to the stored string.
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining(RETIRED));
    });

    // FileIndexingAlert (and the file browser, and the chat attachment panel) render FabFile.error
    // verbatim in a tooltip to any user who can see the file - the field's stated contract is that
    // whoever writes it keeps it user-safe. A refusal is the newest writer of that field.
    it('stores a user-safe reason, with no internal ids or model names in it', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, embeddingModel: RETIRED });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();

      const [, storedError] = h.markFailedIfNotAlready.mock.calls[0] as [string, string];
      expect(storedError).not.toContain(RETIRED);
      expect(storedError).not.toContain('ff1');
      expect(storedError).toMatch(/Reprocess it/);
    });

    // The rescue sweep selects purely on `vectorizeEnqueueFailedAt`, so every file it delivers
    // arrives already stranded. A refusal that left that stamp in place would be re-enqueued,
    // refused and re-DLQ'd on every cycle forever - declining to RE-stamp does nothing, because
    // the stamp is how the sweep found the file. It has to come off.
    it('drops the stranded stamp on a refusal, so the rescue sweep stops re-enqueueing it', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, embeddingModel: RETIRED });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(h.fabFileUpdateOne).toHaveBeenCalledWith(
        { _id: 'ff1' },
        { $unset: { vectorizeEnqueueFailedAt: 1 }, $set: { error: null } }
      );
      // Never re-armed either - that is the other half of the same loop.
      expect(h.fabFileUpdateOne).not.toHaveBeenCalledWith({ _id: 'ff1' }, markerWrite);
    });

    // markFailedIfNotAlready only writes into a file whose `error` is empty, and a stranded file
    // always carries the transient one that stopped it. Without the undo first, the refusal reason
    // is swallowed and the user goes on reading "SQS throttled" while the real, actionable message
    // never lands.
    it('replaces the stale transient error with the refusal reason', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, embeddingModel: RETIRED });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      const clearedAt = h.fabFileUpdateOne.mock.invocationCallOrder[0];
      const accountedAt = h.markFailedIfNotAlready.mock.invocationCallOrder[0];
      expect(clearedAt).toBeLessThan(accountedAt); // undo first, or the write below is a no-op
      expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', expect.stringContaining('Reprocess'));
      // The strand's batch charge is given back before the refusal is charged, so the file is
      // counted failed once rather than twice.
      expect(h.revertFileFailure).toHaveBeenCalled();
      // And the refusal then charges it - once, against the file's own batch. Losing this leaves a
      // batch that can never reach a terminal state, since the refused file never completes either.
      expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', expect.stringContaining('Reprocess'));
      expect(h.incrementCounters).toHaveBeenCalledTimes(1);
      expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
    });

    // clearStrandedMarkers clears `error` only when this handler owns it, so a file stranded while
    // holding a chunking/vectorizing error from elsewhere keeps that error - and markFailedIfNotAlready
    // writes only into an unerrored file. Without a superseding write the refusal reason would land
    // nowhere but the log: the user reads a stale transient reason, and because the surviving error
    // carries no VECTORIZE_ENQUEUE_ERROR_PREFIX, no later resume can clear it either.
    it('writes the refusal reason over a foreign error it is not allowed to clear', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, error: 'Chunking failed: corrupt PDF' });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.markFailedIfNotAlready.mockResolvedValue(false); // the foreign error is still there

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      // The foreign error survived the undo, as it must.
      expect(h.fabFileUpdateOne).toHaveBeenCalledWith({ _id: 'ff1' }, { $unset: { vectorizeEnqueueFailedAt: 1 } });
      // ...and the refusal replaces it anyway, because it is terminal and names a different cause.
      expect(h.supersedeFailureError).toHaveBeenCalledWith('ff1', expect.stringContaining('Reprocess'));
      // The MANIFEST ENTRY moves with the file record, and this is the assertion that makes the
      // superseding path distinguishable from the one that leaves the two disagreeing. Without it
      // the entry keeps the foreign text, revertFileFailure's prefix guard declines on the next
      // delivery while clearStrandedMarkers succeeds, and the refusal re-runs as a first failure
      // and charges this one file's failure to the batch twice.
      expect(h.supersedeFileError).toHaveBeenCalledWith('batch-1', 'ff1', expect.stringContaining('Reprocess'));
      // Error text only. updateFileStatus would restamp failureCounted: false and strip the
      // attribution the outgoing failure's counters are handed back by - the same double charge
      // from the other side.
      expect(h.updateFileStatus).not.toHaveBeenCalled();
      // Superseding the message must not charge the batch a second failure for the same file.
      expect(h.incrementCounters).not.toHaveBeenCalled();
    });

    // The pair above is two writes to two collections with no transaction, and their shared catch
    // swallows a failure of either - so the ORDER is what decides which half-done state a lost
    // write leaves behind, and only one of the two orders is recoverable. Entry first leaves the
    // file holding the foreign error, so `ownsError` stays false, the next delivery runs no undo
    // and simply retries both writes. File first leaves `ownsError` true, so the next delivery
    // clears the file while revertFileFailure declines on the entry's stale foreign text, and the
    // refusal re-runs as a first failure and charges the batch twice - the very divergence the
    // pair exists to close. Both assertions below fail if the two writes are swapped back.
    it('leaves the file error alone when the manifest entry could not be superseded', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, error: 'Chunking failed: corrupt PDF' });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.markFailedIfNotAlready.mockResolvedValue(false);
      h.supersedeFileError.mockRejectedValueOnce(new Error('manifest write lost'));

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(h.supersedeFileError).toHaveBeenCalled();
      expect(h.supersedeFailureError).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('manifest write lost'));
    });

    // The pair is ATOMIC, not merely ordered, and ordering it would not have been enough: NOTHING
    // redelivers a refused file to retry the write that lost. This point is reached only on the
    // final SQS attempt, so the message DLQs next; the stranded sweep selects on
    // `vectorizeEnqueueFailedAt`, which this path never stamps and the undo just cleared; and the
    // un-chunked sweep needs chunkCount: 0, which a chunked file never has. A half-written pair is
    // therefore permanent, and it diverges the two guards that read the two records - `ownsError`
    // on the file, revertFileFailure's prefix match on the entry - in one direction or the other
    // whichever half is lost. `transactionDepth` is what separates "ran together" from "ran in a
    // row": drop the withTransaction wrapper and both writes still happen, in this order, at
    // depth 0.
    it('writes the manifest entry and the file record inside one transaction', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, error: 'Chunking failed: corrupt PDF' });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.markFailedIfNotAlready.mockResolvedValue(false);
      const depths: number[] = [];
      h.supersedeFileError.mockImplementationOnce(async () => {
        depths.push(h.transactionDepth.current);
      });
      h.supersedeFailureError.mockImplementationOnce(async () => {
        depths.push(h.transactionDepth.current);
        return null;
      });

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(depths).toEqual([1, 1]);
    });

    // The `if (batchId)` guard, which nothing pinned. A file outside any batch has no manifest
    // entry to rewrite, and an undefined batchId would reach the batch collection as a filter
    // matched by shape rather than one that matches nothing.
    it('skips the manifest write for a file that belongs to no batch', async () => {
      h.findAccessibleById.mockResolvedValue({
        ...stranded,
        batchId: undefined,
        error: 'Chunking failed: corrupt PDF',
      });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.markFailedIfNotAlready.mockResolvedValue(false);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(h.supersedeFileError).not.toHaveBeenCalled();
      // The file record is still superseded: the refusal reason is what the user reads, and a file
      // with no batch has no second record to disagree with.
      expect(h.supersedeFailureError).toHaveBeenCalledWith('ff1', expect.stringContaining('Reprocess'));
    });

    // supersedeFailureError's `{ returnDocument: 'before' }` read-back is the only record of why the file was
    // already failing, and this warn is its only consumer - so the flag's contract is only actually
    // observable here. Drop the `if (replaced)` and the second case below starts reporting a
    // destroyed error that never existed.
    it('logs the error it destroyed, so the reason it overwrote survives somewhere', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, error: 'Chunking failed: corrupt PDF' });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.markFailedIfNotAlready.mockResolvedValue(false);
      h.supersedeFailureError.mockResolvedValueOnce('Chunking failed: corrupt PDF');

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Superseded the stored error on ff1: Chunking failed: corrupt PDF')
      );
    });

    it('says nothing about superseding when there was no stored error to destroy', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, error: 'Chunking failed: corrupt PDF' });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.markFailedIfNotAlready.mockResolvedValue(false);
      h.supersedeFailureError.mockResolvedValueOnce(null);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Superseded the stored error'));
    });

    // `supersedes` defaults OFF, and the default is the load-bearing half: first-error-wins is
    // right for every transient failure, because a chunking or vectorizing error from elsewhere is
    // still true and must not be papered over by a retry of this handler. Flipping the default to
    // `true` left all 86 tests green before this case existed.
    it('leaves a foreign error alone when the hand-off fails transiently rather than refusing', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, error: 'Chunking failed: corrupt PDF' });
      h.findVectorlessChunkIds.mockResolvedValue(['c1']);
      h.markFailedIfNotAlready.mockResolvedValue(false); // the foreign error is still there
      h.sendToQueue.mockRejectedValue(new Error('SQS unavailable'));

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/SQS unavailable/);

      // Positive control first: the transient failure WAS accounted, so a silent no-op cannot pass
      // this test by accident.
      expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', expect.stringContaining('SQS unavailable'));
      expect(h.supersedeFailureError).not.toHaveBeenCalled();
      expect(h.supersedeFileError).not.toHaveBeenCalled();
    });

    // The other half of the same predicate: `!isFirstFailure` gates the superseding write, so a
    // refusal on a file that carried NO error takes the ordinary CAS and must not follow it with an
    // unpredicated second write of the same text.
    it('does not supersede when the refusal is itself the first error on the file', async () => {
      h.findAccessibleById.mockResolvedValue({ ...stranded, error: null });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue([RETIRED]);
      h.markFailedIfNotAlready.mockResolvedValue(true);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/no longer available/);

      expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', expect.stringContaining('Reprocess'));
      expect(h.supersedeFailureError).not.toHaveBeenCalled();
      expect(h.supersedeFileError).not.toHaveBeenCalled();
      // The CAS already wrote the reason, so the batch takes the normal first-failure accounting.
      expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', expect.stringContaining('Reprocess'));
      expect(h.incrementCounters).toHaveBeenCalledTimes(1);
    });

    // A database failure reading the committed space is NOT a refusal. Caught as one, its raw
    // driver message would be written to `FabFile.error` with `supersedes` set - straight into a
    // tooltip for every user who can see the file, and unclearable forever, since the text carries
    // no VECTORIZE_ENQUEUE_ERROR_PREFIX for `ownsError` to recognise on any later delivery.
    it('lets a failed evidence read propagate instead of storing it as a refusal', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.distinctEmbeddingModelsByFabFileId.mockRejectedValue(new Error('connection timed out'));

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/connection timed out/);

      expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
      expect(h.supersedeFailureError).not.toHaveBeenCalled();
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });

    it('refuses a file whose vectors already span two spaces, rather than picking one', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: true });
      h.distinctEmbeddingModelsByFabFileId.mockResolvedValue(['text-embedding-ada-002', 'voyage-3']);

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(/more than one search space/);

      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('2 embedding spaces'));
    });

    // Absence of evidence is not evidence of a conflict. Most of the corpus predates per-chunk
    // labeling, and its vectors are usually in the deployment default already - refusing all of
    // them to prevent a hazard that may not be there would strand a healthy population. So this
    // arm reports instead of preventing, which is the other half of the acceptance bar.
    it('warns but still resumes when vectors exist in no recorded space and no label is usable', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: true }); // no label
      h.countUnlabeledVectorChunksByFabFileId.mockResolvedValue(4);

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ embeddingModel: 'text-embedding-3-small' })
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('no recorded embedding space'));
    });

    it('says nothing when there are no vectors to be split in the first place', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: true }); // no label

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('embedding space'));
    });

    it('falls back to the file label for unrecorded vectors where that label is still usable', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, embeddingModel: 'voyage-3' });
      h.countUnlabeledVectorChunksByFabFileId.mockResolvedValue(4);

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ embeddingModel: 'voyage-3' })
      );
      // ...and it says so. A label here is intent, not observation: this arm knows strictly LESS
      // than `mixed` (zero spaces confirmed by a chunk row rather than one) yet chooses on the
      // label alone, so leaving it silent while the better-informed shape warned would be the same
      // inversion `mixed` was split out of `single` to fix. It is also the last moment the shape is
      // observable - the resume's own chunk stamping then labels these rows with the model this
      // pass picked, and resolveFileLabel certifies the result without a warning of its own.
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('no recorded embedding space'));
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('voyage-3'));
    });

    it('prefers the file label over the default when the file holds no vectors at all', async () => {
      // The chunks were SIZED against the file label, so with no vectors to contradict it, it still
      // wins over a default that has moved since. Label differs from the default, or "always take
      // the default" reads as a pass.
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, embeddingModel: 'voyage-3' });

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ embeddingModel: 'voyage-3' })
      );
    });

    it('still takes the deployment default when the file holds no vectors at all', async () => {
      // Nothing embedded yet - no space to contradict, so a moved default (or a label that has left
      // the enum) is free to apply. Refusing here would strand every legitimately un-embedded file.
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true, embeddingModel: RETIRED });

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ embeddingModel: 'text-embedding-3-small' })
      );
    });

    it('asks nothing of the chunk collection for a file that is already fully vectorized', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', chunked: true });
      h.findVectorlessChunkIds.mockResolvedValue([]);

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.distinctEmbeddingModelsByFabFileId).not.toHaveBeenCalled();
      expect(h.countUnlabeledVectorChunksByFabFileId).not.toHaveBeenCalled();
    });
  });

  it("batches the fan-out at the operator's chunk-batch size per message", async () => {
    h.chunkFabfile.mockResolvedValue(Array.from({ length: 120 }, (_, i) => ({ id: `c${i}` })));
    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.sendToQueue).toHaveBeenCalledTimes(3);
    const sizes = h.sendToQueue.mock.calls.map(([, msg]) => (msg as { chunkIds: string[] }).chunkIds.length);
    expect(sizes).toEqual([50, 50, 20]);
  });

  // The batch-accounting half of the same recovery. The strand wrote three things (file error,
  // manifest entry, both failure counters) and the resume used to reverse only the first, so a
  // file that recovered still reported as a failure on its batch - and 'failed' is in no success
  // path's claim set, so it could never reach 'complete' either.
  describe('reverses the batch accounting the strand wrote', () => {
    const stranded = {
      id: 'ff1',
      batchId: 'batch-1',
      chunked: true,
      error: 'Could not hand off for vector indexing: SQS throttled',
      vectorizeEnqueueFailedAt: new Date(),
    };

    it('puts the entry back to chunking and hands the failure counters back before re-sending', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.findVectorlessChunkIds.mockResolvedValue(['c0']);

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.revertFileFailure).toHaveBeenCalledWith('batch-1', 'ff1', 'chunking', {
        errorPrefix: 'Could not hand off for vector indexing',
      });
      // Ordering is load-bearing: the vectorize handler claims from ['chunking','uploaded',
      // 'pending'], so a message that lands while the entry still reads 'failed' loses its claim.
      const revertOrder = h.revertFileFailure.mock.invocationCallOrder[0];
      expect(revertOrder).toBeLessThan(h.sendToQueue.mock.invocationCallOrder[0]);
    });

    it('reopens a batch the strand already finalized, so the recovered file can still be counted', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.findVectorlessChunkIds.mockResolvedValue(['c0']);
      await dispatch(makeEvent(payload), {} as never, mockLogger);
      // The reopen carries the revert's own eligibility predicate so it never fires blind.
      expect(h.reopenFinalizedWithErrors).toHaveBeenCalledWith('batch-1', {
        fabFileId: 'ff1',
        errorPrefix: 'Could not hand off for vector indexing',
      });
      expect(h.reopenFinalizedWithErrors.mock.invocationCallOrder[0]).toBeLessThan(
        h.revertFileFailure.mock.invocationCallOrder[0]
      );
    });

    it('claims a file whose chunks already hold every vector straight to complete, and pays it its vectorizedFiles', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.findVectorlessChunkIds.mockResolvedValue([]);

      await dispatch(makeEvent(payload), {} as never, mockLogger);

      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.revertFileFailure).toHaveBeenCalledWith('batch-1', 'ff1', 'complete', {
        errorPrefix: 'Could not hand off for vector indexing',
        alsoIncrement: { vectorizedFiles: 1 },
      });
      expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
    });

    it('touches no batch accounting for a file that was never stranded', async () => {
      h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', chunked: true });
      h.findVectorlessChunkIds.mockResolvedValue(['c0']);
      await dispatch(makeEvent(payload), {} as never, mockLogger);
      expect(h.revertFileFailure).not.toHaveBeenCalled();
      expect(h.reopenFinalizedWithErrors).not.toHaveBeenCalled();
    });

    it('leaves the batch alone when the entry carries a failure this handler does not own', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.findVectorlessChunkIds.mockResolvedValue(['c0']);
      h.revertFileFailure.mockResolvedValue(null); // no entry of ours matched
      await dispatch(makeEvent(payload), {} as never, mockLogger);
      // Nothing was reopened here (the batch was never terminal), so there is no verdict to put back.
      expect(h.finalizeBatchIfComplete).not.toHaveBeenCalled();
      expect(h.sendToQueue).toHaveBeenCalled(); // the recovery itself still runs
    });

    it('re-settles a batch it reopened when the revoke turns out not to be ours', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.findVectorlessChunkIds.mockResolvedValue(['c0']);
      h.reopenFinalizedWithErrors.mockResolvedValue({ id: 'batch-1', failedFiles: 1 });
      h.revertFileFailure.mockResolvedValue(null);
      await dispatch(makeEvent(payload), {} as never, mockLogger);
      // Nothing else re-finalizes a reopened batch: finalizeBatchIfComplete only runs off counter
      // increments, so leaving it would park a settled batch at 'processing' until the daily cron.
      expect(h.finalizeBatchIfComplete).toHaveBeenCalledWith({ id: 'batch-1', failedFiles: 1 }, expect.anything());
    });

    it('never fails the delivery over the correction: the file keeps its vectors either way', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.findVectorlessChunkIds.mockResolvedValue(['c0']);
      h.revertFileFailure.mockRejectedValue(new Error('mongo down'));
      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).resolves.toBeUndefined();
      expect(h.sendToQueue).toHaveBeenCalled();
    });

    it('re-records the failure on the batch when the resumed fan-out fails again', async () => {
      h.findAccessibleById.mockResolvedValue(stranded);
      h.findVectorlessChunkIds.mockResolvedValue(['c0']);
      h.sendToQueue.mockRejectedValue(new Error(ENQUEUE_ERR));

      await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(ENQUEUE_ERR);

      // The undo cleared the file's error first, so markFailedIfNotAlready wins again and the
      // batch is re-charged the failure it was just given back - never left short of one.
      expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', expect.stringContaining(ENQUEUE_ERR));
      expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
    });
  });
});

describe('fabFileChunk handler - pre-flight failures are accounted', () => {
  // A pre-flight throw (deleted user, missing embedding-model setting) used to escape all
  // failure accounting, leaving `error` unset. `error` is the terminal-exclusion clause of
  // buildFabFileChunkScanFilter, so the daily un-chunked rescue sweep re-enqueued the same
  // orphan every day and refilled the DLQ forever.
  const MISSING_USER_ERR = 'User not found for userId: u1';

  beforeEach(() => {
    vi.clearAllMocks();
    h.fabFileFindOneAndUpdate.mockResolvedValue({ _id: 'ff1', batchId: 'batch-1' } as never);
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.deferFailureIfRetryable.mockResolvedValue(false);
    h.markFailedIfNotAlready.mockResolvedValue(true);
    h.incrementCounters.mockResolvedValue({
      failedFiles: 1,
      processingFailedFiles: 1,
      vectorizedFiles: 0,
      totalFiles: 3,
    });
    h.completedBatchStatus.mockReturnValue(undefined);
  });

  it('marks the file errored (terminal for the rescue sweep) when the user is gone, and re-throws', async () => {
    h.userFindById.mockResolvedValueOnce(null as never);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(MISSING_USER_ERR);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', MISSING_USER_ERR);
    expect(h.chunkFabfile).not.toHaveBeenCalled();
  });

  it('accounts the missing-user failure into its batch so the batch still reaches a terminal state', async () => {
    h.userFindById.mockResolvedValueOnce(null as never);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(MISSING_USER_ERR);
    expect(h.updateFileStatus).toHaveBeenCalledWith('batch-1', 'ff1', 'failed', MISSING_USER_ERR);
    expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
    expect(h.finalizeBatchIfComplete).toHaveBeenCalled();
  });

  it('routes the missing-user failure through the same retry gate as a chunk failure', async () => {
    h.userFindById.mockResolvedValueOnce(null as never);
    h.deferFailureIfRetryable.mockResolvedValue(true);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(MISSING_USER_ERR);
    expect(h.deferFailureIfRetryable).toHaveBeenCalledWith(expect.anything(), FAB_FILE_CHUNK_MAX_RECEIVE_COUNT, {
      fabFileId: 'ff1',
      batchId: 'batch-1',
      action: 'Chunking',
      errorMessage: MISSING_USER_ERR,
      logger: mockLogger,
    });
    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.incrementCounters).not.toHaveBeenCalled();
  });

  it('accounts a missing embedding-model setting the same way', async () => {
    h.getSettingsValue.mockResolvedValue(undefined);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow();
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', 'Default embedding model not found');
  });

  it('releases the chunk claim even though pre-flight threw', async () => {
    h.userFindById.mockResolvedValueOnce(null as never);
    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow(MISSING_USER_ERR);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: 'ff1' }), {
      $set: { isChunking: false },
    });
  });
});

describe('fabFileChunk handler - unsupported file format', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getSettingsValue.mockResolvedValue('text-embedding-3-small');
    h.chunkFabfile.mockResolvedValue([]);
    h.markFailedIfNotAlready.mockResolvedValue(true);
    h.claimFileStatus.mockResolvedValue(true);
    h.incrementCounters.mockResolvedValue({ failedFiles: 1, processingFailedFiles: 1, totalFiles: 1 });
    h.completedBatchStatus.mockReturnValue(undefined);
  });

  // A legacy binary Office file chunks to nothing on every attempt, so a retry cannot help: it is
  // failed on the first delivery, with a reason the user can act on, and the message is consumed.
  it('fails a file with no reader on the first delivery and tells the user why', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', mimeType: 'application/x-cfb' });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.deferFailureIfRetryable).not.toHaveBeenCalled();
    expect(h.markFailedIfNotAlready).toHaveBeenCalledWith('ff1', expect.stringContaining('not supported'));
    expect(h.updateFileStatus).toHaveBeenCalledWith(
      'batch-1',
      'ff1',
      'failed',
      expect.stringContaining('not supported')
    );
    expect(h.incrementCounters).toHaveBeenCalledWith('batch-1', { failedFiles: 1, processingFailedFiles: 1 });
    expect(h.sendToClient).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ fabFileId: 'ff1', chunkStatus: 'failed' })
    );
    // Not also counted as a completed file.
    expect(h.claimFileStatus).not.toHaveBeenCalledWith('batch-1', 'ff1', expect.anything(), 'complete');
    expect(h.incrementCounter).not.toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
  });

  // The zero-chunk stamp makes a redelivery skip the file, so it must not land before the failure
  // does: a transient error while recording the failure would otherwise leave the file "complete".
  it('leaves the file unstamped for redelivery when recording the failure throws', async () => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', mimeType: 'application/x-cfb' });
    h.markFailedIfNotAlready.mockRejectedValueOnce(new Error('mongo blip'));
    const stamp = [
      { _id: 'ff1', chunkClaimedAt: expect.any(Date) },
      { $set: { noExtractableTextAt: expect.any(Date) } },
    ];

    await expect(dispatch(makeEvent(payload), {} as never, mockLogger)).rejects.toThrow('mongo blip');
    expect(h.fabFileUpdateOne).not.toHaveBeenCalledWith(...stamp);

    await dispatch(makeEvent(payload), {} as never, mockLogger);
    expect(h.markFailedIfNotAlready).toHaveBeenCalledTimes(2);
    expect(h.fabFileUpdateOne).toHaveBeenCalledWith(...stamp);
  });

  it.each([
    ['a supported type', 'application/pdf'],
    ['a text type chunked as plain text', 'text/x-python'],
    ['a file with no recorded type', undefined],
  ])('still completes %s that chunks to zero', async (_label, mimeType) => {
    h.findAccessibleById.mockResolvedValue({ id: 'ff1', batchId: 'batch-1', mimeType });
    h.incrementCounter.mockResolvedValue({ vectorizedFiles: 1, totalFiles: 1 });

    await dispatch(makeEvent(payload), {} as never, mockLogger);

    expect(h.markFailedIfNotAlready).not.toHaveBeenCalled();
    expect(h.incrementCounter).toHaveBeenCalledWith('batch-1', 'vectorizedFiles');
  });
});
