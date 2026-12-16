import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  findOne: vi.fn(),
  updateOne: vi.fn(),
  findOneAndUpdate: vi.fn(),
  findById: vi.fn(),
  userFindById: vi.fn(),
  getSettingsValue: vi.fn(),
  claimFileStatus: vi.fn(),
  incrementCounter: vi.fn(),
  moderateUploadedFile: vi.fn(),
  sendToClient: vi.fn(),
  sendToQueue: vi.fn(),
  recomputeUploaded: vi.fn(),
  finalizeBatchIfComplete: vi.fn(),
  completedBatchStatus: vi.fn(),
  changeStorageSize: vi.fn(),
  admit: vi.fn(),
  recordRejectedUploadBatch: vi.fn(),
  recordLandedObject: vi.fn(),
  withTransaction: vi.fn(),
}));

// withContext just threads a logger; the handler body is the subject.
vi.mock('@bike4mind/server-utils/s3/utils', () => ({
  withContext: (fn: unknown) => fn,
  decodeS3Key: (k: string) => k,
  findWithRetry: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue: h.getSettingsValue },
  changeStorageSize: h.changeStorageSize,
  dataLakeBatchRepository: { claimFileStatus: h.claimFileStatus, incrementCounter: h.incrementCounter },
  FabFile: {
    findOne: h.findOne,
    updateOne: h.updateOne,
    // A Query: awaitable as-is, or via .lean() as the storage claim reads it.
    findOneAndUpdate: (...args: unknown[]) => {
      const result = Promise.resolve(h.findOneAndUpdate(...args));
      return Object.assign(result, { lean: () => result });
    },
    findById: h.findById,
  },
  imageModerationIncidentRepository: {},
  User: { findById: h.userFindById },
  withTransaction: h.withTransaction,
}));
// storageCharge reads these through their model subpaths; it gets the same stand-ins.
vi.mock('@bike4mind/database/models/content/FabFileModel', async () => ({
  FabFile: (await import('@bike4mind/database')).FabFile,
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async () => ({
  changeStorageSize: (await import('@bike4mind/database')).changeStorageSize,
}));
vi.mock('@bike4mind/services/llm/imageModerationGate', () => ({ moderateImageOrThrow: vi.fn() }));
vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  isMediaOnlyMimeType: () => false,
}));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap: vi.fn(async () => ({})), getSettingsValue: () => true }));
vi.mock('@bike4mind/utils/imageModeration', () => ({ RekognitionImageModerationService: class {} }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ download: vi.fn(), downloadRange: vi.fn() }),
}));
vi.mock('@bike4mind/server-utils/s3/moderateUploadedFile', () => ({ moderateUploadedFile: h.moderateUploadedFile }));
vi.mock('@bike4mind/server-utils/s3/uploadModerationMeter', () => ({ buildUploadModerationMeter: () => ({}) }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/s3/uploadSizeGate', () => ({ admitLandedUpload: h.admit }));
vi.mock('@bike4mind/server-utils/s3/recordRejectedUploadBatch', () => ({
  recordRejectedUploadBatch: h.recordRejectedUploadBatch,
}));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: h.sendToClient }));
vi.mock('@bike4mind/server-utils/dataLakes/recomputeStatsForUploadedFile', () => ({
  recomputeStatsForUploadedFile: h.recomputeUploaded,
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeBatchProgress', () => ({
  finalizeBatchIfComplete: h.finalizeBatchIfComplete,
  completedBatchStatus: h.completedBatchStatus,
}));
vi.mock('sst', () => ({
  Resource: { websocket: { managementEndpoint: 'wss://test' }, fabFileChunkQueue: { url: 'http://sqs/chunk' } },
}));

vi.mock('@bike4mind/server-utils/s3/moderationScan', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordLandedObject: h.recordLandedObject,
}));

import { func } from './objectCreated';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), updateMetadata: vi.fn() };
const run = (key = 'uploads/report.pdf', eventTime?: string, eTag?: string) =>
  (func as unknown as (e: unknown, c: unknown, l: unknown) => Promise<void>)(
    { Records: [{ eventTime, s3: { object: { key, size: 10, eTag } } }] },
    {},
    logger
  );

const metadata = (over: Record<string, unknown> = {}) => ({
  id: 'ff1',
  _id: 'ff1',
  userId: 'u1',
  mimeType: 'application/pdf',
  tags: [{ name: 'datalake:acme' }],
  save: vi.fn(),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.withTransaction.mockImplementation((fn: (session: unknown) => Promise<unknown>) => fn(undefined));
  h.updateOne.mockResolvedValue({ modifiedCount: 1, matchedCount: 1 });
  h.findOneAndUpdate.mockResolvedValue({ id: 'ff1' });
  h.moderateUploadedFile.mockResolvedValue({ moderationStatus: 'clean' });
  h.userFindById.mockReturnValue({ session: () => ({ id: 'u1', currentStorageSize: 1, save: vi.fn() }) });
  h.getSettingsValue.mockResolvedValue(false);
  h.claimFileStatus.mockResolvedValue(true);
  h.incrementCounter.mockResolvedValue({ uploadedFiles: 1 });
  h.admit.mockResolvedValue(true);
  h.recordLandedObject.mockReset();
  h.recordLandedObject.mockResolvedValue(undefined);
});

describe('objectCreated - measured-size gate', () => {
  it('accounts a rejected batch file without completing or chunking it', async () => {
    const file = metadata({ status: 'pending', batchId: 'b1' });
    h.findOne.mockResolvedValue(file);
    h.admit.mockResolvedValue(false);

    await run();

    expect(h.recordRejectedUploadBatch).toHaveBeenCalledWith(file, logger);
    expect(h.sendToQueue).not.toHaveBeenCalled();
    expect(file.save).not.toHaveBeenCalled();
  });

  it('includes rejected tombstones in the landing lookup so cleanup can be retried', async () => {
    h.findOne.mockResolvedValue(null);

    await run();

    expect(h.findOne).toHaveBeenCalledWith(
      { filePath: 'uploads/report.pdf', $or: [{ deletedAt: null }, { uploadRejectedAt: { $ne: null } }] },
      null,
      { includeDeleted: true }
    );
  });

  it('withdraws an upload the gate rejects before completing, scanning or charging it', async () => {
    h.findOne.mockResolvedValue(metadata({ fileSize: 4, status: 'pending' }));
    h.admit.mockResolvedValue(false);

    await run();

    expect(h.admit).toHaveBeenCalledWith(
      expect.objectContaining({ fileSize: 4, status: 'pending' }),
      10,
      'uploads/report.pdf',
      expect.anything()
    );
    expect(h.updateOne).not.toHaveBeenCalled();
    expect(h.moderateUploadedFile).not.toHaveBeenCalled();
    expect(h.findOneAndUpdate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});

describe('objectCreated - overwrite of a judged object', () => {
  it('sends a verdict for another version back to pending before claiming, so the new bytes are scanned', async () => {
    h.findOne.mockResolvedValue(metadata({ status: 'complete', moderationStatus: 'clean', moderationETag: 'etag-a' }));

    await run('uploads/report.pdf', undefined, 'etag-b');

    expect(h.recordLandedObject).toHaveBeenCalledWith('ff1', 'uploads/report.pdf', logger);
    expect(h.recordLandedObject.mock.invocationCallOrder[0]).toBeLessThan(
      h.findOneAndUpdate.mock.invocationCallOrder[0]
    );
    expect(h.moderateUploadedFile).toHaveBeenCalledTimes(1);
  });
});

describe('objectCreated - reconciliation failure', () => {
  it('retries before scanning or charging when current object reconciliation fails', async () => {
    h.findOne.mockResolvedValue(metadata({ status: 'complete', moderationStatus: 'blocked' }));
    h.recordLandedObject.mockRejectedValueOnce(new Error('head unavailable'));
    await expect(run()).rejects.toThrow('head unavailable');
    expect(h.moderateUploadedFile).not.toHaveBeenCalled();
    expect(h.findOneAndUpdate).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});

describe('objectCreated - untracked-file skip list', () => {
  it('skips a libreoncology/mock-oral/ object before any metadata lookup', async () => {
    await run('libreoncology/mock-oral/scene-1/audio.mp3');

    expect(h.findOne).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      'Skipping S3 event for untracked file: libreoncology/mock-oral/scene-1/audio.mp3'
    );
  });

  it.each(['libreoncology/mock-oral-archive/x', 'uploads/libreoncology/mock-oral/x'])(
    'still looks up %s, which only contains the prefix text',
    async key => {
      h.findOne.mockResolvedValue(null);

      await run(key);

      expect(h.findOne).toHaveBeenCalledWith(expect.objectContaining({ filePath: key }), null, {
        includeDeleted: true,
      });
    }
  );
});

describe('objectCreated - data lake stats (#1342)', () => {
  it('recomputes the lakes the file joined, now that its bytes have landed', async () => {
    // The lake meta-tag was stamped when the row was created, before any bytes existed. This
    // event is the first point the count is honest - and counting activates a draft lake.
    const file = metadata();
    h.findOne.mockResolvedValue(file);

    await run();

    expect(h.recomputeUploaded).toHaveBeenCalledWith(file, { logger });
  });

  it('still hands a batch file over, leaving the per-batch skip to the helper', async () => {
    // Keeping the rule in one place is what stops the hosted and self-host paths disagreeing.
    const file = metadata({ batchId: 'b1' });
    h.findOne.mockResolvedValue(file);

    await run();

    expect(h.recomputeUploaded).toHaveBeenCalledWith(file, { logger });
  });

  it('accounts a skipped batch file as skippedFiles, not a hang until the reconciler', async () => {
    // autochunk is off (the beforeEach default), so this file never reaches the chunk/vectorize
    // handlers - without this, the batch's completion threshold would never close on its own.
    const file = metadata({ batchId: 'b1' });
    h.findOne.mockResolvedValue(file);
    h.incrementCounter.mockResolvedValue({ id: 'b1', skippedFiles: 1, failedFiles: 0 });
    // The batch crosses its threshold on this skip, so the payload reports a terminal status.
    h.completedBatchStatus.mockReturnValue('completed');

    await run();

    expect(h.claimFileStatus).toHaveBeenCalledWith('b1', 'ff1', ['uploaded', 'pending'], 'skipped');
    expect(h.incrementCounter).toHaveBeenCalledWith('b1', 'skippedFiles');
    expect(h.finalizeBatchIfComplete).toHaveBeenCalledWith({ id: 'b1', skippedFiles: 1, failedFiles: 0 }, logger);
    // The uploadedFiles/vectorizedFiles branches both send their own counter in the progress
    // event; skippedFiles must too, or a client reading it sees a stale value until reload.
    expect(h.sendToClient).toHaveBeenCalledWith(
      'u1',
      'wss://test',
      expect.objectContaining({ action: 'data_lake_batch_progress', batchId: 'b1', skippedFiles: 1 })
    );
  });

  it('does not double-count a batch file that is actually chunked', async () => {
    const file = metadata({ batchId: 'b1' });
    h.findOne.mockResolvedValue(file);
    h.getSettingsValue.mockResolvedValue(true); // enableKnowledgeAutoChunk on

    await run();

    expect(h.sendToQueue).toHaveBeenCalled();
    expect(h.finalizeBatchIfComplete).not.toHaveBeenCalled();
  });

  it('does not recompute when no FabFile matches the uploaded key', async () => {
    h.findOne.mockResolvedValue(null);

    await run();

    expect(h.recomputeUploaded).not.toHaveBeenCalled();
  });
});

describe('objectCreated - upload status is recorded independently of post-processing', () => {
  let file: ReturnType<typeof metadata> & { status?: string; moderationStatus?: string };

  beforeEach(() => {
    file = metadata({ status: 'pending', moderationStatus: 'pending' });
    h.findOne.mockResolvedValue(file);
    h.findOneAndUpdate.mockResolvedValue({ ...file, moderationStatus: 'scanning' });
  });

  it("marks the file 'complete' even when the owner lookup fails", async () => {
    h.userFindById.mockReturnValue({ session: () => null });

    await run();

    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: 'ff1', status: { $ne: 'complete' } },
      { $set: { status: 'complete' } }
    );
  });

  it('recomputes the lakes the file joined even when the owner lookup fails', async () => {
    h.userFindById.mockReturnValue({ session: () => null });

    await run();

    expect(h.recomputeUploaded).toHaveBeenCalledWith(file, { logger });
  });

  it("marks the file 'complete' before a moderation scan that throws", async () => {
    h.moderateUploadedFile.mockRejectedValue(new Error('Rekognition unavailable'));

    await expect(run()).rejects.toThrow('Rekognition unavailable');

    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: 'ff1', status: { $ne: 'complete' } },
      { $set: { status: 'complete' } }
    );
  });

  it('marks the file complete on the happy path and writes the moderation verdict', async () => {
    await run();

    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: 'ff1', status: { $ne: 'complete' } },
      { $set: { status: 'complete' } }
    );
    expect(file.status).toBe('complete');
    // The verdict goes out as its own claim-guarded write, not through the document save (which
    // cannot be conditioned on the claim) - see the guard tests below.
    expect(h.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'ff1', moderationStatus: 'scanning' }),
      expect.objectContaining({ $set: { moderationStatus: 'clean' } }),
      expect.anything()
    );
    expect(file.save).toHaveBeenCalled();
  });

  it('skips the status write when a redelivered event finds the file already complete', async () => {
    file.status = 'complete';

    await run();

    expect(h.updateOne).not.toHaveBeenCalledWith(
      { _id: 'ff1', status: { $ne: 'complete' } },
      { $set: { status: 'complete' } }
    );
  });
});

describe('objectCreated - moderation claim identity', () => {
  let file: ReturnType<typeof metadata> & { status?: string; moderationStatus?: string };

  beforeEach(() => {
    file = metadata({ status: 'pending', moderationStatus: 'pending' });
    h.findOne.mockResolvedValue(file);
    h.findOneAndUpdate.mockResolvedValue({ ...file, moderationStatus: 'scanning' });
  });

  it('stamps moderationClaimedAt on the claim so the rescue sweep can reclaim by claim age', async () => {
    // Without the stamp this door - the ordinary hosted-upload path - rides the sweep's legacy
    // updatedAt fallback, which any unrelated write to the row resets. moderationClaimedAt exists
    // precisely to replace that.
    await run();

    expect(h.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'ff1', moderationStatus: { $in: ['pending', null] } },
      { $set: { moderationStatus: 'scanning', moderationClaimedAt: expect.any(Date) } },
      { returnDocument: 'after' }
    );
  });

  it('guards the verdict write on the exact claim stamp, and clears it', async () => {
    await run();

    const claimStamp = h.findOneAndUpdate.mock.calls[0][1].$set.moderationClaimedAt;
    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: 'ff1', moderationStatus: 'scanning', moderationClaimedAt: claimStamp },
      { $set: { moderationStatus: 'clean' }, $unset: { moderationClaimedAt: 1 } },
      { session: undefined }
    );
  });

  it('hands its claim back when the scan throws, so the async retry of this event can rescan', async () => {
    // Left on 'scanning', the Lambda retry loses the claim to this very invocation, skips the scan
    // and exits cleanly - the file then stays unservable until the daily rescue sweep.
    h.moderateUploadedFile.mockRejectedValue(new Error('moderation unavailable after 6 attempts'));

    await expect(run()).rejects.toThrow('moderation unavailable');

    const claimStamp = h.findOneAndUpdate.mock.calls[0][1].$set.moderationClaimedAt;
    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: 'ff1', moderationStatus: 'scanning', moderationClaimedAt: claimStamp },
      expect.objectContaining({ $set: expect.objectContaining({ moderationStatus: 'pending' }) })
    );
  });

  it('still surfaces the scan failure when releasing the claim also fails', async () => {
    h.moderateUploadedFile.mockRejectedValue(new Error('moderation unavailable after 6 attempts'));
    h.updateOne.mockImplementation(async (filter: Record<string, unknown>) => {
      if ('moderationClaimedAt' in filter) throw new Error('mongo down');
      return { matchedCount: 1, modifiedCount: 1 };
    });

    await expect(run()).rejects.toThrow('moderation unavailable');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not release moderation claim'));
  });

  it('skips the record without rethrowing when the object was deleted before the scan read it', async () => {
    // The uploader deleted the file mid-scan: a retry can only hit the same absence, so throwing
    // would just burn Lambda's async retries and log an invoke error.
    h.moderateUploadedFile.mockRejectedValue(
      Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' })
    );

    await expect(run()).resolves.toBeUndefined();

    const claimStamp = h.findOneAndUpdate.mock.calls[0][1].$set.moderationClaimedAt;
    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: 'ff1', moderationStatus: 'scanning', moderationClaimedAt: claimStamp },
      expect.objectContaining({ $set: expect.objectContaining({ moderationStatus: 'pending' }) })
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('was removed from storage'));
    expect(h.recomputeUploaded).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('still rethrows a 404 that is not NoSuchKey, so a bucket misconfig is retried', async () => {
    h.moderateUploadedFile.mockRejectedValue(
      Object.assign(new Error('The specified bucket does not exist'), {
        name: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      })
    );

    await expect(run()).rejects.toThrow('bucket does not exist');
  });

  it('does not touch a claim it never won when the transaction throws', async () => {
    h.findOneAndUpdate.mockResolvedValue(null);
    h.findById.mockReturnValue({ session: () => ({ moderationStatus: 'scanning' }) });
    h.userFindById.mockReturnValue({
      session: () => ({
        id: 'u1',
        currentStorageSize: 1,
        save: vi.fn().mockRejectedValue(new Error('write conflict')),
      }),
    });

    await expect(run()).rejects.toThrow('write conflict');

    expect(h.updateOne).not.toHaveBeenCalledWith(
      expect.objectContaining({ moderationStatus: 'scanning' }),
      expect.anything()
    );
  });

  it("adopts the winner's byte-sniffed mime type when it loses the claim", async () => {
    // The on-demand route can win the claim and persist a corrected type; running the lake stats on
    // the client-declared one would classify the file wrongly.
    h.findOneAndUpdate.mockResolvedValue(null);
    h.findById.mockReturnValue({ session: () => ({ moderationStatus: 'clean', mimeType: 'image/jpeg' }) });

    await run();

    expect(h.moderateUploadedFile).not.toHaveBeenCalled();
    expect(file.mimeType).toBe('image/jpeg');
    expect(h.recomputeUploaded).toHaveBeenCalledWith(file, { logger });
  });

  it('discards its verdict and reports pending when the claim was superseded mid-scan', async () => {
    // The rescue sweep returned this stale 'scanning' row to 'pending' while the scan ran, and a
    // successor re-claimed it. An unguarded write here would clobber the successor's verdict -
    // including un-quarantining a file it had just confirmed 'blocked'. The client is told
    // 'pending' (not yet servable, keep waiting); the successor reports the real verdict.
    h.moderateUploadedFile.mockResolvedValue({ moderationStatus: 'blocked', blockReason: 'explicit' });
    h.updateOne.mockImplementation(async (filter: Record<string, unknown>) =>
      'moderationClaimedAt' in filter ? { matchedCount: 0, modifiedCount: 0 } : { matchedCount: 1, modifiedCount: 1 }
    );

    await run();

    expect(h.sendToClient).toHaveBeenCalledWith(
      'u1',
      'wss://test',
      expect.objectContaining({ action: 'image_moderation_status', moderationStatus: 'pending' })
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('superseded'));
  });
});

describe('objectCreated - scan deferred by the moderation allowance', () => {
  const deferral = { moderationStatus: 'pending', deferReason: 'moderation_budget', correctedMimeType: 'image/gif' };
  let file: ReturnType<typeof metadata>;
  const claimStamp = () => h.findOneAndUpdate.mock.calls[0][1].$set.moderationClaimedAt;
  const isClaimWrite = (call: unknown[]) => 'moderationClaimedAt' in (call[0] as Record<string, unknown>);

  beforeEach(() => {
    file = metadata({ status: 'complete', moderationStatus: 'pending', mimeType: 'image/png' });
    h.findOne.mockResolvedValue(file);
    h.findOneAndUpdate.mockResolvedValue({ ...file, moderationStatus: 'scanning' });
    h.moderateUploadedFile.mockResolvedValue(deferral);
  });

  it('leaves the row pending, hands the claim back without counting an attempt, and does not rethrow', async () => {
    await expect(run()).resolves.toBeUndefined();

    const claimWrites = h.updateOne.mock.calls.filter(isClaimWrite);
    expect(claimWrites).toHaveLength(1);
    const [filter, update] = claimWrites[0];
    expect(filter).toEqual({ _id: 'ff1', moderationStatus: 'scanning', moderationClaimedAt: claimStamp() });
    expect(update.$set).toMatchObject({ moderationStatus: 'pending' });
    expect(update.$inc).toBeUndefined();
    expect(file.mimeType).toBe('image/gif');
    expect(h.sendToClient).toHaveBeenCalledWith(
      'u1',
      'wss://test',
      expect.objectContaining({ action: 'image_moderation_status', moderationStatus: 'pending' })
    );
  });

  it('does not scan again when the transaction retries after a deferral', async () => {
    h.withTransaction.mockImplementation(async (fn: (session: unknown) => Promise<unknown>) => {
      await fn(undefined);
      return fn(undefined);
    });

    await run();

    expect(h.moderateUploadedFile).toHaveBeenCalledTimes(1);
    expect(h.updateOne.mock.calls.filter(isClaimWrite)).toHaveLength(1);
  });

  it('logs and carries on when the deferred claim cannot be handed back', async () => {
    h.updateOne.mockImplementation(async (filter: Record<string, unknown>) => {
      if ('moderationClaimedAt' in filter) throw new Error('mongo down');
      return { matchedCount: 1, modifiedCount: 1 };
    });

    await expect(run()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('could not release deferred moderation claim'));
  });
});

describe('objectCreated - storage charge', () => {
  const isStorageClaim = (filter: Record<string, unknown>) => '$or' in filter;

  it('charges a legacy no-status row in full, judging it by its status before the flip to complete', async () => {
    // The claim's pre-image already carries the 'complete' this handler wrote, which on a pre-cutoff
    // row would read as legacy-charged and undercharge it by its old size.
    h.findOne.mockResolvedValue(metadata());
    h.findOneAndUpdate.mockImplementation(async (filter: Record<string, unknown>) =>
      isStorageClaim(filter)
        ? { fileSize: 4, status: 'complete', createdAt: new Date('2026-01-01T00:00:00.000Z') }
        : { id: 'ff1' }
    );

    await run('uploads/report.pdf', '2026-01-01T00:00:00.000Z');

    expect(h.changeStorageSize).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), 10);
  });

  it('leaves the recorded size alone when the storage-charge claim is refused', async () => {
    // A late event for an earlier write of the same path loses the claim to the newer write, which
    // already recorded its own size. Overwriting it from this event's stale size would make the
    // counter's truth disagree with the bytes actually charged.
    const file = metadata({ fileSize: 1 }) as ReturnType<typeof metadata> & { fileSize?: number };
    h.findOne.mockResolvedValue(file);
    h.findOneAndUpdate.mockImplementation(async (filter: Record<string, unknown>) =>
      isStorageClaim(filter) ? null : { id: 'ff1' }
    );

    await run('uploads/report.pdf', '2026-01-01T00:00:00.000Z');

    expect(h.changeStorageSize).not.toHaveBeenCalled();
    expect(file.fileSize).toBe(1);
  });

  it('charges the owner once it wins the storage-charge claim on the row', async () => {
    h.findOne.mockResolvedValue(metadata());

    await run('uploads/report.pdf', '2026-01-01T00:00:00.000Z');

    const eventTime = new Date('2026-01-01T00:00:00.000Z');
    expect(h.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: 'ff1',
        storageExempt: { $ne: true },
        $or: [{ storageChargedAt: null }, { storageChargedAt: { $lt: eventTime } }],
      },
      { $set: { storageChargedAt: eventTime, fileSize: 10 } },
      expect.objectContaining({ returnDocument: 'before' })
    );
    expect(h.changeStorageSize).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), 10);
  });

  it('charges a rewritten object only the difference from the bytes already charged', async () => {
    h.findOne.mockResolvedValue(metadata());
    h.findOneAndUpdate.mockImplementation(async (filter: Record<string, unknown>) =>
      isStorageClaim(filter) ? { fileSize: 4, storageChargedAt: new Date('2025-12-31T00:00:00.000Z') } : { id: 'ff1' }
    );

    await run('uploads/report.pdf', '2026-01-01T00:00:00.000Z');

    expect(h.changeStorageSize).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), 6);
  });

  it('does not charge an upload that was already charged', async () => {
    // A redelivered event, or a notebook import's object the import charged in its own transaction.
    h.findOne.mockResolvedValue(metadata());
    h.findOneAndUpdate.mockImplementation(async (filter: Record<string, unknown>) =>
      isStorageClaim(filter) ? null : { id: 'ff1' }
    );

    await run();

    expect(h.changeStorageSize).not.toHaveBeenCalled();
  });

  describe('a retry after a failed attempt on a legacy no-status row', () => {
    // A stored row: pre-cutoff, never stamped, no status. Writes made inside the transaction are
    // buffered and land only when its callback resolves, as a rolled-back transaction's would.
    let row: Record<string, unknown>;
    let pending: Array<() => void>;
    const session = { id: 'session' };
    let docs: Array<ReturnType<typeof metadata>>;

    beforeEach(() => {
      row = { fileSize: 4, createdAt: new Date('2026-01-01T00:00:00.000Z') };
      pending = [];
      docs = [];
      h.withTransaction.mockImplementation(async (fn: (s: unknown) => Promise<unknown>) => {
        pending = [];
        const result = await fn(session);
        pending.forEach(write => write());
        return result;
      });
      h.findOne.mockImplementation(async () => {
        const doc = metadata({ ...row });
        doc.save.mockImplementation(async () => {
          const { status } = doc as Record<string, unknown>;
          pending.push(() => Object.assign(row, { status }));
        });
        docs.push(doc);
        return doc;
      });
      h.updateOne.mockImplementation(
        async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
          if ('status' in filter) Object.assign(row, update.$set);
          return { modifiedCount: 1, matchedCount: 1 };
        }
      );
      h.findOneAndUpdate.mockImplementation(
        async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
          if (!isStorageClaim(filter)) return { id: 'ff1' };
          const pre = { ...row };
          pending.push(() => Object.assign(row, update.$set));
          return pre;
        }
      );
    });

    const retryCharges = async () => {
      await expect(run('uploads/report.pdf', '2026-01-01T00:00:00.000Z')).rejects.toThrow('transient');
      expect(row.status).toBeUndefined();
      h.changeStorageSize.mockClear();

      await run('uploads/report.pdf', '2026-01-01T00:00:00.000Z');

      expect(h.changeStorageSize).toHaveBeenCalledTimes(1);
      expect(h.changeStorageSize).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), 10);
      expect(row.status).toBe('complete');
      expect(docs.at(-1)?.save).toHaveBeenCalledWith({ session });
    };

    it('charges the full new size when the first attempt failed before the save', async () => {
      h.moderateUploadedFile.mockRejectedValueOnce(new Error('transient'));
      await retryCharges();
    });

    it('charges the full new size when the first attempt failed after the save', async () => {
      const failingUser = { id: 'u1', currentStorageSize: 1, save: vi.fn().mockRejectedValue(new Error('transient')) };
      h.userFindById.mockReturnValueOnce({ session: () => failingUser });
      await retryCharges();
    });
  });

  it("still marks a legacy no-status row 'complete' when the owner lookup fails", async () => {
    h.findOne.mockResolvedValue(metadata({ createdAt: new Date('2026-01-01T00:00:00.000Z') }));
    h.userFindById.mockReturnValue({ session: () => null });

    await run();

    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: 'ff1', status: { $ne: 'complete' } },
      { $set: { status: 'complete' } }
    );
  });

  it('charges a redelivered event once', async () => {
    h.findOne.mockResolvedValue(metadata());
    let stamp: Date | undefined;
    h.findOneAndUpdate.mockImplementation(
      async (filter: Record<string, unknown>, update: { $set: { storageChargedAt?: Date } }) => {
        if (!isStorageClaim(filter)) return { id: 'ff1' };
        const next = update.$set.storageChargedAt as Date;
        if (stamp && stamp >= next) return null;
        const pre = { storageChargedAt: stamp };
        stamp = next;
        return pre;
      }
    );

    await run('uploads/report.pdf', '2026-01-01T00:00:00.000Z');
    await run('uploads/report.pdf', '2026-01-01T00:00:00.000Z');

    expect(h.changeStorageSize).toHaveBeenCalledTimes(1);
  });
});

describe('objectCreated - ai:generate-only uploads', () => {
  const generateUploadPassed = () => h.moderateUploadedFile.mock.calls[0][0].generateUpload;

  beforeEach(() => {
    h.findOneAndUpdate.mockResolvedValue({ id: 'ff1', moderationStatus: 'scanning' });
  });

  it('scans a marked file under the generate-upload constraint', async () => {
    h.findOne.mockResolvedValue(
      metadata({ moderationStatus: 'pending', sourceMetadata: { uploadedVia: 'ai-generate-key-upload' } })
    );
    await run('k.png');
    expect(generateUploadPassed()).toBeDefined();
  });

  it('scans an unmarked file without it', async () => {
    h.findOne.mockResolvedValue(metadata({ moderationStatus: 'pending' }));
    await run('k.png');
    expect(generateUploadPassed()).toBeUndefined();
  });
});

describe('objectCreated - transaction retry after a transient save failure', () => {
  it('never has a save in flight when withTransaction re-runs the callback', async () => {
    const file = metadata({ status: 'pending', moderationStatus: 'pending' });
    h.findOne.mockResolvedValue(file);
    h.findOneAndUpdate.mockResolvedValue({ ...file, moderationStatus: 'scanning' });

    // Mongoose throws ParallelSaveError when a document is saved while an earlier save of it is pending.
    let userSaveInFlight = false;
    let userSaveOverlapped = false;
    const user = {
      id: 'u1',
      currentStorageSize: 1,
      save: vi.fn(async () => {
        if (userSaveInFlight) userSaveOverlapped = true;
        userSaveInFlight = true;
        await new Promise(resolve => setTimeout(resolve, 20));
        userSaveInFlight = false;
      }),
    };
    h.userFindById.mockReturnValue({ session: () => user });

    let metadataSaves = 0;
    file.save.mockImplementation(async () => {
      metadataSaves += 1;
      if (metadataSaves === 1) throw Object.assign(new Error('write conflict'), { code: 112 });
    });

    // Re-run the callback straight after a rejection, as withTransaction does for transient errors.
    h.withTransaction.mockImplementation(async (fn: (session: unknown) => Promise<unknown>) => {
      try {
        return await fn(undefined);
      } catch {
        return fn(undefined);
      }
    });

    await run();

    expect(metadataSaves).toBe(2);
    expect(userSaveOverlapped).toBe(false);
    expect(user.save).toHaveBeenCalledTimes(1);
  });
});
