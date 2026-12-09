import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOT_WARMUP_BUDGET_MS, runBootWarmup } from './bootWarmup';

const makeLogger = () => ({ info: vi.fn(), warn: vi.fn() });

describe('runBootWarmup', () => {
  afterEach(() => vi.useRealTimers());

  it('runs every step once, in order', async () => {
    const calls: string[] = [];
    const steps = ['a', 'b', 'c'].map(name => ({
      name,
      run: async () => {
        calls.push(name);
      },
    }));

    const report = await runBootWarmup({ steps, logger: makeLogger() });

    expect(calls).toEqual(['a', 'b', 'c']);
    expect(report.steps.map(s => [s.name, s.outcome])).toEqual([
      ['a', 'ok'],
      ['b', 'ok'],
      ['c', 'ok'],
    ]);
    expect(report.skipped).toEqual([]);
  });

  it('keeps going after a step fails, whether it rejects or throws', async () => {
    const logger = makeLogger();
    const last = vi.fn().mockResolvedValue(undefined);

    const report = await runBootWarmup({
      steps: [
        { name: 'rejects', run: () => Promise.reject(new Error('no route to host')) },
        {
          name: 'throws',
          run: () => {
            throw new Error('not configured');
          },
        },
        { name: 'last', run: last },
      ],
      logger,
    });

    expect(last).toHaveBeenCalledTimes(1);
    expect(report.steps.map(s => s.outcome)).toEqual(['failed', 'failed', 'ok']);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('rejects'),
      expect.objectContaining({ error: 'no route to host' })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('throws'),
      expect.objectContaining({ error: 'not configured' })
    );
  });

  it('stops waiting at the budget for a step that never settles and skips the rest', async () => {
    vi.useFakeTimers();
    const never = vi.fn(() => new Promise<void>(() => {}));
    const after = vi.fn().mockResolvedValue(undefined);

    const pending = runBootWarmup({
      steps: [
        { name: 'hangs', run: never },
        { name: 'after', run: after },
      ],
      logger: makeLogger(),
      budgetMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const report = await pending;

    expect(report.steps).toEqual([{ name: 'hangs', ms: 1_000, outcome: 'timed-out' }]);
    expect(report.skipped).toEqual(['after']);
    expect(after).not.toHaveBeenCalled();
  });

  it('still reports a step that fails after the budget gave up on it', async () => {
    vi.useFakeTimers();
    const logger = makeLogger();
    const late = () => new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('gave up')), 2_000));

    const pending = runBootWarmup({ steps: [{ name: 'late', run: late }], logger, budgetMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const report = await pending;
    expect(report.steps[0].outcome).toBe('timed-out');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('late'),
      expect.objectContaining({ error: 'gave up' })
    );
  });

  it('logs one summary carrying the per-step timings', async () => {
    const logger = makeLogger();

    const report = await runBootWarmup({ steps: [{ name: 'only', run: async () => {} }], logger });

    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('boot warm-up'), report);
  });
});

describe('boot warm-up budget vs the load balancer', () => {
  // infra/ imports SST globals, so it cannot be imported into a node test - scan the source, as the
  // drain-window guard in server.test.ts does.
  const infraSource = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../../../infra/chatCompletion.ts'),
    'utf8'
  )
    .split('\n')
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n');

  it('fits between the first passing health check and the one that opens traffic', () => {
    const healthChecks = [
      ...infraSource.matchAll(
        /path:\s*'\/health',[\s\S]{0,200}?interval:\s*'?(\d+)[\s\S]{0,200}?healthyThreshold:\s*(\d+)/g
      ),
    ].map(m => ({ intervalSeconds: Number(m[1]), healthyThreshold: Number(m[2]) }));
    // The shared target group and the service's own load balancer each declare one.
    expect(healthChecks).toHaveLength(2);

    for (const { intervalSeconds, healthyThreshold } of healthChecks) {
      expect(BOOT_WARMUP_BUDGET_MS).toBeLessThan(intervalSeconds * (healthyThreshold - 1) * 1000);
    }
  });
});
