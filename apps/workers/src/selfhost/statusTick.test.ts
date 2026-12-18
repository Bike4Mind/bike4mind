import type { Logger } from '@bike4mind/observability';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { run } = vi.hoisted(() => ({ run: vi.fn<(options: { emitMetrics: boolean }) => Promise<unknown>>() }));
vi.mock('@workers/cron/statusTick', () => ({ runStatusTickCron: run }));

import { SelfHostWorker } from './selfHostWorker';
import { registerStatusTick, STATUS_TICK_INTERVAL_MS } from './statusTick';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
let worker: SelfHostWorker;

beforeEach(() => {
  vi.useFakeTimers();
  run.mockReset().mockResolvedValue({ ran: true });
  worker = new SelfHostWorker(logger);
  registerStatusTick(worker);
});

afterEach(async () => {
  await worker.stop();
  vi.useRealTimers();
});

describe('local status tick schedule', () => {
  it('matches the hosted one-minute cadence', () => {
    expect(STATUS_TICK_INTERVAL_MS).toBe(60_000);
  });

  it('ticks once at boot and then every minute, without CloudWatch metrics', async () => {
    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledExactlyOnceWith({ emitMetrics: false });

    await vi.advanceTimersByTimeAsync(STATUS_TICK_INTERVAL_MS - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(STATUS_TICK_INTERVAL_MS);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
