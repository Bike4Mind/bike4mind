import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Logger } from '@bike4mind/observability';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@workers/cron/lakePlaceholderSweep', () => ({ runLakePlaceholderSweep: run }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ receiveFromQueue: vi.fn(), deleteFromQueue: vi.fn() }));

const { SelfHostWorker } = await import('./selfHostWorker');
const { registerLakePlaceholderSweep, LAKE_PLACEHOLDER_SWEEP_INTERVAL_MS } = await import('./lakePlaceholderSweep');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

beforeEach(() => {
  vi.useFakeTimers();
  run.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

it('sweeps once a day, not at startup', async () => {
  expect(LAKE_PLACEHOLDER_SWEEP_INTERVAL_MS).toBe(24 * 60 * 60_000);
  const worker = new SelfHostWorker(logger);
  registerLakePlaceholderSweep(worker);
  worker.start();
  expect(run).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(LAKE_PLACEHOLDER_SWEEP_INTERVAL_MS - 1);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(1);
  await worker.stop();
});
