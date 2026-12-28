import { beforeEach, describe, expect, it } from 'vitest';
import { FabFile, fabFileRepository } from '../models/content/FabFileModel';
import { setupMongoTest } from '../__test__/utils';

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const cutoff = () => ago(HOUR);

describe('admin file repair queries', () => {
  setupMongoTest();

  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  const stuck = (over: Record<string, unknown> = {}) =>
    FabFile.create({
      userId: 'u1',
      fileName: 'notes.pdf',
      type: 'FILE',
      chunkCount: 4,
      vectorizedChunkCount: 1,
      error: 'boom',
      vectorizeFailureCause: 'provider',
      vectorizeRepairAttempts: 3,
      vectorsPendingSince: ago(5 * HOUR),
      ...over,
    });

  const groups = async () =>
    (await fabFileRepository.countVectorRepairGroups(cutoff()))
      .map(({ cause, running, gaveUp, count }) => ({ cause, running, gaveUp, count }))
      .sort((a, b) => `${a.cause}${a.gaveUp}`.localeCompare(`${b.cause}${b.gaveUp}`));

  it('splits each cause into waiting and gave up, and reports the oldest', async () => {
    await stuck({ vectorsPendingSince: ago(9 * HOUR) });
    await stuck();
    await stuck({ vectorizeRepairAttempts: 1 });
    await stuck({ vectorizeFailureCause: 'credits', vectorizeRepairAttempts: 0 });

    expect(await groups()).toEqual([
      { cause: 'credits', running: false, gaveUp: true, count: 1 },
      { cause: 'provider', running: false, gaveUp: false, count: 1 },
      { cause: 'provider', running: false, gaveUp: true, count: 2 },
    ]);
    const [oldest] = (await fabFileRepository.countVectorRepairGroups(cutoff())).filter(
      row => row.cause === 'provider' && row.gaveUp
    );
    expect(Date.now() - oldest.oldestAt.getTime()).toBeGreaterThan(8 * HOUR);
  });

  it('counts a stuck file with no stored cause as stopped', async () => {
    await stuck({ vectorizeFailureCause: null, error: null });

    expect(await groups()).toEqual([{ cause: 'stopped', running: false, gaveUp: true, count: 1 }]);
  });

  it('marks a claimed repair as running until a newer hand-off failure', async () => {
    await stuck({ vectorizeFailureCause: null, vectorizeRepairAttemptedAt: ago(60_000) });

    expect(await groups()).toEqual([{ cause: 'stopped', running: true, gaveUp: false, count: 1 }]);
    expect(await fabFileRepository.countGaveUpVectorRepairs(cutoff(), { limit: 100 })).toBe(0);

    await FabFile.updateMany({}, { vectorizeEnqueueFailedAt: new Date() });

    expect(await groups()).toEqual([{ cause: 'stopped', running: false, gaveUp: true, count: 1 }]);
  });

  it('counts a repair started before the minimum age even after the claim cleared its only failure marker', async () => {
    const file = await stuck({ error: null, vectorsPendingSince: ago(60_000) });
    const attemptedAt = new Date();
    const group = { cause: 'provider', userId: 'u1' } as const;

    expect(await fabFileRepository.claimVectorizeRetry(file.id, attemptedAt, group)).not.toBeNull();
    expect(await groups()).toEqual([{ cause: 'stopped', running: true, gaveUp: false, count: 1 }]);
  });

  it('leaves out files that need no repair', async () => {
    await stuck({ vectorized: true });
    await stuck({ deletedAt: new Date() });
    await stuck({ archivedAt: new Date() });
    await stuck({ chunkStallReason: 'vectorizePaused' });
    await stuck({ vectorsPendingSince: null });
    // Still on its first pass: nothing has failed yet.
    await stuck({ error: null, vectorizeFailureCause: null, vectorsPendingSince: ago(60_000) });

    expect(await groups()).toEqual([]);
  });

  it('leaves out a file being chunked unless the chunking is its own repair', async () => {
    await stuck({ isChunking: true });
    await stuck({ vectorizeFailureCause: null, vectorizeRepairAttemptedAt: ago(60_000), isChunking: true });

    expect(await groups()).toEqual([{ cause: 'stopped', running: true, gaveUp: false, count: 1 }]);
  });

  it('lists the oldest retryable files of a cause, up to the limit', async () => {
    const newer = await stuck();
    const oldest = await stuck({ vectorsPendingSince: ago(9 * HOUR), userId: 'u2' });
    await stuck({ vectorizeFailureCause: 'database' });

    expect(await fabFileRepository.findVectorRepairRetryCandidates('provider', cutoff(), 1)).toEqual([
      { id: oldest.id, userId: 'u2' },
    ]);
    const all = await fabFileRepository.findVectorRepairRetryCandidates('provider', cutoff(), 500);
    expect(all.map(file => file.id)).toEqual([oldest.id, newer.id]);
  });

  it('lists null-cause and stored stopped files together, skipping running and chunking ones', async () => {
    const noCause = await stuck({ vectorizeFailureCause: null });
    const stored = await stuck({ vectorizeFailureCause: 'stopped', vectorsPendingSince: ago(4 * HOUR) });
    await stuck({ vectorizeFailureCause: null, vectorizeRepairAttemptedAt: ago(60_000) });
    await stuck({ vectorizeFailureCause: 'stopped', isChunking: true });

    const listed = await fabFileRepository.findVectorRepairRetryCandidates('stopped', cutoff(), 500);

    expect(listed.map(file => file.id)).toEqual([noCause.id, stored.id]);
  });

  it.each([
    { vectorizeFailureCause: 'database' },
    { vectorizeFailureCause: 'credits' },
    { userId: 'u2' },
    { chunkStallReason: 'vectorizePaused' },
  ])('leaves a listed file alone if its state changes to %j', async change => {
    const file = await stuck();
    const [candidate] = await fabFileRepository.findVectorRepairRetryCandidates('provider', cutoff(), 1);
    expect(candidate.id).toBe(file.id);
    await FabFile.updateOne({ _id: file.id }, { $set: change });

    const claim = await fabFileRepository.claimVectorizeRetry(candidate.id, new Date(), {
      cause: 'provider',
      userId: candidate.userId,
    });

    expect(claim).toBeNull();
    expect(await FabFile.findById(file.id).lean()).toMatchObject(change);
  });

  it('counts only retryable files that used every try', async () => {
    await stuck();
    await stuck({ vectorizeRepairAttempts: 2 });
    await stuck({ vectorizeFailureCause: 'access' });

    expect(await fabFileRepository.countGaveUpVectorRepairs(cutoff(), { limit: 100 })).toBe(1);
  });
});
