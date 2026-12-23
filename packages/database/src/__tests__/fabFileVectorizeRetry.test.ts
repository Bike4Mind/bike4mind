import { describe, it, expect, beforeEach } from 'vitest';
import { FabFile, fabFileRepository } from '../models/content/FabFileModel';
import { setupMongoTest } from '../__test__/utils';

describe('owner vectorize Retry claim', () => {
  setupMongoTest();

  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  const failed = (over: Record<string, unknown> = {}) =>
    FabFile.create({
      userId: 'u1',
      fileName: 'notes.pdf',
      type: 'FILE',
      chunkCount: 4,
      vectorizedChunkCount: 1,
      error: 'boom',
      vectorizeFailureCause: 'provider',
      vectorizeRepairAttempts: 3,
      ...over,
    });

  it('clears the cause, keeps the error, resets the tries and returns what it replaced', async () => {
    const { id } = await failed();

    const previous = await fabFileRepository.claimVectorizeRetry(id, new Date());
    const stored = await FabFile.findById(id).lean();

    expect(previous).toMatchObject({ vectorizeFailureCause: 'provider', vectorizeRepairAttempts: 3 });
    expect(stored).toMatchObject({
      chunked: true,
      error: 'boom',
      vectorizeFailureCause: null,
      vectorizeRepairAttempts: 0,
    });
    expect(stored?.vectorsPendingSince).toBeInstanceOf(Date);
    expect(stored?.vectorizeRepairAttemptedAt).toBeInstanceOf(Date);
  });

  it('refuses a second claim while the first is running', async () => {
    const { id } = await failed({ vectorizeEnqueueFailedAt: new Date(Date.now() - 60_000) });

    const claims = await Promise.all([
      fabFileRepository.claimVectorizeRetry(id, new Date()),
      fabFileRepository.claimVectorizeRetry(id, new Date()),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('refuses a first run that is still in flight', async () => {
    const { id } = await failed({ error: null, vectorizeFailureCause: null, vectorsPendingSince: new Date() });

    expect(await fabFileRepository.claimVectorizeRetry(id, new Date())).toBeNull();
  });

  it.each([
    { vectorized: true, vectorizedChunkCount: 4 },
    { vectorized: true, vectorizedChunkCount: 1 },
    { chunkCount: 0 },
    { isChunking: true },
    { deletedAt: new Date() },
    { archivedAt: new Date() },
  ])('refuses %o', async over => {
    const { id } = await failed(over);

    expect(await fabFileRepository.claimVectorizeRetry(id, new Date())).toBeNull();
  });

  it('restores the failure when the send failed', async () => {
    const attemptedAt = new Date();
    const { id } = await failed({ chunked: false, chunkStallReason: 'vectorizePaused' });
    const previous = await fabFileRepository.claimVectorizeRetry(id, attemptedAt);

    await fabFileRepository.restoreVectorizeRetry(id, attemptedAt, previous!);

    expect(await FabFile.findById(id).lean()).toMatchObject({
      error: 'boom',
      vectorizeRepairAttempts: 3,
      chunked: false,
      chunkStallReason: 'vectorizePaused',
      vectorsPendingSince: null,
    });
  });

  it('does not restore over a failure recorded by a worker after the send', async () => {
    const attemptedAt = new Date();
    const { id } = await failed();
    const previous = await fabFileRepository.claimVectorizeRetry(id, attemptedAt);
    await fabFileRepository.recordVectorizeFailure(id, 'credits', 'Buy credits', attemptedAt);

    await fabFileRepository.restoreVectorizeRetry(id, attemptedAt, previous!);

    expect(await FabFile.findById(id).lean()).toMatchObject({
      vectorizeFailureCause: 'credits',
      vectorizeRepairAttempts: 0,
    });
  });
});
