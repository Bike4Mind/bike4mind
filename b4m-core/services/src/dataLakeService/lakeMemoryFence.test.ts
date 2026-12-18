import { describe, expect, it, vi } from 'vitest';
import { withLakeMemoryFence } from './lakeMemoryFence';

const makeRepo = () => ({
  claimLakeMemoryRehome: vi.fn().mockResolvedValue(true),
  releaseLakeMemoryRehome: vi.fn().mockResolvedValue(undefined),
  claimLakeMemoryExtraction: vi.fn().mockResolvedValue(true),
  releaseLakeMemoryExtraction: vi.fn().mockResolvedValue(undefined),
});

const run = (repo: ReturnType<typeof makeRepo>, fn: () => Promise<unknown>) =>
  withLakeMemoryFence('lake-1', fn, { dataLakeRepository: repo, sleep: async () => {}, maxAttempts: 1 });

describe('withLakeMemoryFence release', () => {
  it('releases both leases and rethrows when fn throws', async () => {
    const repo = makeRepo();
    const boom = new Error('fn failed');
    await expect(run(repo, () => Promise.reject(boom))).rejects.toBe(boom);
    expect(repo.releaseLakeMemoryExtraction).toHaveBeenCalledTimes(1);
    expect(repo.releaseLakeMemoryRehome).toHaveBeenCalledTimes(1);
  });

  it('still releases the rehome fence when the extraction release throws', async () => {
    const repo = makeRepo();
    repo.releaseLakeMemoryExtraction.mockRejectedValue(new Error('release failed'));
    await expect(run(repo, async () => 'ok')).rejects.toThrow('release failed');
    expect(repo.releaseLakeMemoryRehome).toHaveBeenCalledTimes(1);
  });

  it('does not mask fn error with a release failure', async () => {
    const repo = makeRepo();
    repo.releaseLakeMemoryExtraction.mockRejectedValue(new Error('release failed'));
    const boom = new Error('fn failed');
    const outcome = await run(repo, () => Promise.reject(boom)).catch(e => e);
    expect(repo.releaseLakeMemoryRehome).toHaveBeenCalledTimes(1);
    expect(outcome).toBe(boom);
  });
});
