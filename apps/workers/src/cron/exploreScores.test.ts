import { beforeEach, describe, expect, it, vi } from 'vitest';

const { connectDB, runExploreScores, info } = vi.hoisted(() => ({
  connectDB: vi.fn(),
  runExploreScores: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({ connectDB }));
vi.mock('@bike4mind/database/models/content/runExploreScores', () => ({ runExploreScores }));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    info = info;
    warn() {}
    error() {}
  },
}));
vi.mock('@bike4mind/server-utils/status/cronHeartbeat', () => ({
  withCronHeartbeat: <Args extends unknown[], Result>(_name: string, fn: (...args: Args) => Promise<Result>) => fn,
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://host/%STAGE%' } }));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));

import { handler, runExploreScoresJob } from './exploreScores';

describe('exploreScores', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runExploreScores.mockResolvedValue({ updated: 3 });
  });

  it('recomputes scores and logs how many pages were updated', async () => {
    await expect(runExploreScoresJob()).resolves.toEqual({ updated: 3 });
    expect(runExploreScores).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith('[exploreScores] scores updated', { updated: 3 });
  });

  it('connects to the stage database before running', async () => {
    await expect(handler()).resolves.toEqual({ updated: 3 });
    expect(connectDB).toHaveBeenCalledExactlyOnceWith('mongodb://host/test');
    expect(connectDB.mock.invocationCallOrder[0]).toBeLessThan(runExploreScores.mock.invocationCallOrder[0]!);
  });

  it('propagates a failed run', async () => {
    runExploreScores.mockRejectedValueOnce(new Error('db down'));
    await expect(runExploreScoresJob()).rejects.toThrow('db down');
  });
});
