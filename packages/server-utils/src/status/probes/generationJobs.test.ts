import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GENERATION_MIN_FAILING_USERS,
  GENERATION_MIN_FINISHED,
  GENERATION_READ_DEADLINE_MS,
  GENERATION_WINDOW_MS,
  evaluateGenerationRatio,
  generationJobsProbe,
  isPlatformFailure,
} from './generationJobs';
import { makeContext } from './__fixtures__/context';

const counts = (succeeded: number, failed: number, failedUsers = failed) => ({ succeeded, failed, failedUsers });

describe('evaluateGenerationRatio', () => {
  it.each([
    ['no jobs', counts(0, 0), 'ok', null],
    ['one under the minimum, all failed', counts(0, GENERATION_MIN_FINISHED - 1), 'ok', null],
    ['the minimum, none failed', counts(10, 0), 'ok', 0],
    ['exactly 20 percent', counts(8, 2), 'ok', 0.2],
    ['just above 20 percent', counts(79, 21), 'degraded', 0.21],
    ['exactly 50 percent', counts(5, 5), 'degraded', 0.5],
    ['just above 50 percent', counts(4, 6), 'fail', 0.6],
    ['every job failed at the minimum', counts(0, 10), 'fail', 1],
  ] as const)('%s', (_name, input, outcome, ratio) => {
    expect(evaluateGenerationRatio(input)).toEqual({ outcome, finished: input.succeeded + input.failed, ratio });
  });

  it('needs failures from at least the floor of distinct requesters, at 60 percent', () => {
    expect(GENERATION_MIN_FAILING_USERS).toBe(3);
    expect(evaluateGenerationRatio(counts(4, 6, 2))).toMatchObject({ outcome: 'ok', ratio: 0.6 });
    expect(evaluateGenerationRatio(counts(4, 6, 3))).toMatchObject({ outcome: 'fail', ratio: 0.6 });
  });

  it('applies the requester floor to a degraded ratio as well', () => {
    expect(evaluateGenerationRatio(counts(7, 3, 1)).outcome).toBe('ok');
    expect(evaluateGenerationRatio(counts(7, 3, 3)).outcome).toBe('degraded');
  });
});

describe('isPlatformFailure', () => {
  it.each(['content_blocked', 'account_blocked', 'input_image_not_found', 'output_too_large', 'unsupported_input'])(
    'does not count %s',
    code => expect(isPlatformFailure(code)).toBe(false)
  );

  it.each(['provider_timeout', 'provider_error', 'orphaned_submit', 'region_unavailable', 'enqueue_failed'])(
    'counts %s',
    code => expect(isPlatformFailure(code)).toBe(true)
  );

  it('counts a failure that carries no code', () => {
    expect(isPlatformFailure(undefined)).toBe(true);
    expect(isPlatformFailure(null)).toBe(true);
  });

  it.each([400, 401, 403, 404, 422])('leaves out a provider %i', status => {
    expect(isPlatformFailure('provider_error', status)).toBe(false);
  });

  it.each([408, 429, 500, 502, 503])('counts a provider %i', status => {
    expect(isPlatformFailure('provider_error', status)).toBe(true);
  });
});

describe('jobs.generation probe', () => {
  afterEach(() => vi.useRealTimers());

  it('is a public partial probe on the media row, every five minutes at 2/2', () => {
    expect(generationJobsProbe).toMatchObject({
      key: 'jobs.generation',
      componentKey: 'media',
      tier: 'public',
      intervalSec: 300,
      hysteresis: { fail: 2, recover: 2 },
      failImpact: 'partial',
    });
  });

  const runWith = (read: () => Promise<ReturnType<typeof counts>>, signal?: AbortSignal) =>
    generationJobsProbe.run(makeContext({ nowMs: () => 1_000, signal, generationJobs: { counts: vi.fn(read) } }));

  it('asks for the trailing 30 minutes', async () => {
    const read = vi.fn(async () => counts(0, 0));
    await generationJobsProbe.run(makeContext({ nowMs: () => 5_000, generationJobs: { counts: read } }));
    expect(read).toHaveBeenCalledWith(GENERATION_WINDOW_MS, 5_000);
    expect(GENERATION_WINDOW_MS).toBe(1_800_000);
  });

  it('skips when the tick cannot see the jobs', async () => {
    expect(await generationJobsProbe.run(makeContext())).toEqual({ outcome: 'skipped', errorClass: 'not_configured' });
  });

  it('is ok below the minimum however many failed', async () => {
    expect(await runWith(async () => counts(0, 9))).toMatchObject({ outcome: 'ok' });
  });

  it('is ok when one or two requesters account for the failures', async () => {
    expect(await runWith(async () => counts(2, 8, 2))).toMatchObject({ outcome: 'ok' });
  });

  it('degraded above 20 percent, with counts and a class only', async () => {
    expect(await runWith(async () => counts(7, 3))).toEqual({
      outcome: 'degraded',
      latencyMs: 0,
      errorClass: 'generation_failure_ratio',
      errorDetail: '3 of 10 finished generation jobs failed in the last 30 minutes',
    });
  });

  it('fails above 50 percent', async () => {
    expect(await runWith(async () => counts(2, 8))).toMatchObject({ outcome: 'fail' });
  });

  it('skips, with a fixed class, when the read throws', async () => {
    const result = await runWith(async () => {
      throw new Error('sentinel-detail-7f3a');
    });
    expect(result).toEqual({ outcome: 'skipped', errorClass: 'query_failed' });
    expect(JSON.stringify(result)).not.toContain('sentinel-detail-7f3a');
  });

  it('skips on an aborted signal without waiting for the read', async () => {
    const controller = new AbortController();
    controller.abort();
    const never = () => new Promise<ReturnType<typeof counts>>(() => undefined);
    expect(await runWith(never, controller.signal)).toEqual({ outcome: 'skipped', errorClass: 'query_timeout' });
  });

  it('skips when the signal aborts while the read waits', async () => {
    const controller = new AbortController();
    const pending = runWith(() => new Promise<ReturnType<typeof counts>>(() => undefined), controller.signal);
    controller.abort();
    expect(await pending).toEqual({ outcome: 'skipped', errorClass: 'query_timeout' });
  });

  it('skips on its own deadline, before the tick would call it a failure', async () => {
    vi.useFakeTimers();
    const pending = runWith(() => new Promise<ReturnType<typeof counts>>(() => undefined));
    await vi.advanceTimersByTimeAsync(GENERATION_READ_DEADLINE_MS);
    expect(await pending).toEqual({ outcome: 'skipped', errorClass: 'query_timeout' });
    expect(GENERATION_READ_DEADLINE_MS).toBeLessThan(10_000);
  });
});
