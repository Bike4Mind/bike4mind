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

    const previous = await fabFileRepository.claimVectorizeRetry(id);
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
    const { id } = await failed();
    await fabFileRepository.claimVectorizeRetry(id);

    expect(await fabFileRepository.claimVectorizeRetry(id)).toBeNull();
  });

  it('refuses a first run that is still in flight', async () => {
    const { id } = await failed({ error: null, vectorizeFailureCause: null, vectorsPendingSince: new Date() });

    expect(await fabFileRepository.claimVectorizeRetry(id)).toBeNull();
  });

  it.each([
    { vectorized: true, vectorizedChunkCount: 4 },
    { chunkCount: 0 },
    { isChunking: true },
    { deletedAt: new Date() },
  ])('refuses %o', async over => {
    const { id } = await failed(over);

    expect(await fabFileRepository.claimVectorizeRetry(id)).toBeNull();
  });

  it('restores the failure when the send failed', async () => {
    const { id } = await failed({ chunkStallReason: 'vectorizePaused' });
    const previous = await fabFileRepository.claimVectorizeRetry(id);

    await fabFileRepository.restoreVectorizeRetry(id, previous!);

    expect(await FabFile.findById(id).lean()).toMatchObject({
      error: 'boom',
      vectorizeRepairAttempts: 3,
      chunkStallReason: 'vectorizePaused',
    });
  });
});
