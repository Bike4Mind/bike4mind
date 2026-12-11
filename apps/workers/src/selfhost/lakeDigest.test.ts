import { describe, expect, it, vi } from 'vitest';
const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@workers/cron/lakeDigest', () => ({ runLakeDigestJob: run }));
import { registerLakeDigest } from './lakeDigest';

describe('local lake digest schedule', () => {
  it('registers a daily task at 13:00 UTC with no startup run, so a restart never sends at an odd hour', () => {
    const registerDailyUtcTask = vi.fn();
    registerLakeDigest({ registerDailyUtcTask });
    expect(registerDailyUtcTask).toHaveBeenCalledTimes(1);
    expect(registerDailyUtcTask.mock.calls[0]).toEqual(['lakeDigest', 13, expect.any(Function)]);
  });

  it('runs the job without emitting cloud metrics', async () => {
    const registerDailyUtcTask = vi.fn();
    registerLakeDigest({ registerDailyUtcTask });
    await (registerDailyUtcTask.mock.calls[0][2] as () => Promise<void>)();
    expect(run).toHaveBeenCalledWith({ emitMetrics: false });
  });
});
