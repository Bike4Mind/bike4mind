import { describe, expect, it, vi } from 'vitest';

const { run } = vi.hoisted(() => ({ run: vi.fn<() => Promise<{ updated: number }>>() }));
vi.mock('@workers/cron/exploreScores', () => ({ runExploreScoresJob: run }));

import { registerExploreScores } from './exploreScores';
import type { SelfHostWorker } from './selfHostWorker';

describe('local explore scores schedule', () => {
  it('registers a fifteen minute task that also runs at startup and delegates to the job', async () => {
    run.mockResolvedValue({ updated: 2 });
    const registerScheduledTask = vi.fn<SelfHostWorker['registerScheduledTask']>();
    registerExploreScores({ registerScheduledTask });

    const registration = registerScheduledTask.mock.calls[0];
    if (!registration) throw new Error('Explore scores was not registered');
    const [name, interval, task, options] = registration;
    expect({ name, interval, options }).toEqual({
      name: 'exploreScores',
      interval: 15 * 60_000,
      options: { runOnStartup: true },
    });

    await task();
    expect(run).toHaveBeenCalledOnce();
  });

  it('rejects when the job fails so the worker logs it and re-arms', async () => {
    run.mockRejectedValueOnce(new Error('database unavailable'));
    const registerScheduledTask = vi.fn<SelfHostWorker['registerScheduledTask']>();
    registerExploreScores({ registerScheduledTask });

    await expect(registerScheduledTask.mock.calls[0]![2]()).rejects.toThrow('database unavailable');
  });
});
