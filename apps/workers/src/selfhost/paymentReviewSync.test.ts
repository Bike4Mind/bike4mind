import { expect, it, vi } from 'vitest';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@workers/cron/paymentReviewSync', () => ({ runPaymentReviewSync: run }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { STAGE: 'selfhost' } }));

import { registerPaymentReviewSync } from './paymentReviewSync';

it('runs the sync hourly and on startup, and lets a failed run surface', async () => {
  const registerScheduledTask = vi.fn();
  registerPaymentReviewSync({ registerScheduledTask });
  const [name, intervalMs, task, options] = registerScheduledTask.mock.calls[0];
  expect([name, intervalMs, options]).toEqual(['paymentReviewSync', 3_600_000, { runOnStartup: true }]);

  await task();
  expect(run).toHaveBeenCalledTimes(1);
  run.mockRejectedValueOnce(new Error('stripe down'));
  await expect(task()).rejects.toThrow('stripe down');
});
