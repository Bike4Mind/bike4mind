import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, makeCtx, mockTransport } from '../testUtils';
import { IMAGE_STOP_NOTE } from './imageJob';
import { budgetSeconds, stopJob, waitForJob } from './tools';

const ID = '6f1c2a9e-3b7d-4c1e-9a0f-2d5b8e7c4a11';
const JOB = `confirmation:${ID}`;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const run = (tool: typeof waitForJob, args: Record<string, unknown>, ctx = makeCtx()) =>
  tool.handler({ max_wait_seconds: 20, ...args }, ctx);

describe('wait_for_job', () => {
  it('returns once a pending job becomes done', async () => {
    const transport = mockTransport();
    transport.call
      .mockResolvedValueOnce(json(200, { status: 'pending' }))
      .mockResolvedValueOnce(json(200, { status: 'approved' }));
    const p = run(waitForJob, { jobs: [JOB] }, makeCtx({ transport }));
    await vi.advanceTimersByTimeAsync(1000);
    const res = await p;
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { jobs: [{ job: JOB, state: 'done' }] } });
    expect(transport.call).toHaveBeenCalledTimes(2);
  });

  it('ends the http wait at the kind cap, not the host budget', async () => {
    let last = 0;
    const transport = mockTransport(async () => {
      last = Date.now();
      return json(200, { status: 'pending' });
    });
    const start = Date.now();
    const p = run(
      waitForJob,
      { jobs: [JOB], max_wait_seconds: 900 },
      makeCtx({ transport, kind: 'http', waitBudgetSeconds: 5000 })
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await p;
    // last poll falls within one max backoff step of the 25 s cap
    expect(last - start).toBeGreaterThanOrEqual(25_000 - 5000);
    expect(last - start).toBeLessThanOrEqual(25_000);
  });

  it('computes the budget as the minimum of request, host and kind cap', () => {
    expect(budgetSeconds(900, makeCtx({ kind: 'stdio', waitBudgetSeconds: 5000 }))).toBe(900);
    expect(budgetSeconds(900, makeCtx({ kind: 'http', waitBudgetSeconds: 5000 }))).toBe(25);
    expect(budgetSeconds(900, makeCtx({ kind: 'http', waitBudgetSeconds: 10 }))).toBe(10);
    expect(budgetSeconds(5, makeCtx({ kind: 'http', waitBudgetSeconds: 10 }))).toBe(5);
  });

  it('never polls with an aborted signal once the budget ends', async () => {
    const signals: boolean[] = [];
    const transport = mockTransport(async (_op, req) => {
      signals.push(req?.signal?.aborted ?? false);
      return json(200, { status: 'pending' });
    });
    const p = run(waitForJob, { jobs: [JOB], max_wait_seconds: 3 }, makeCtx({ transport }));
    await vi.advanceTimersByTimeAsync(10_000);
    await p;
    expect(signals.length).toBeGreaterThan(1);
    expect(signals.every(aborted => !aborted)).toBe(true);
  });

  it('honours a smaller ctx.waitBudgetSeconds', async () => {
    const transport = mockTransport(async () => json(200, { status: 'pending' }));
    const p = run(waitForJob, { jobs: [JOB], max_wait_seconds: 900 }, makeCtx({ transport, waitBudgetSeconds: 2 }));
    await vi.advanceTimersByTimeAsync(2000);
    await p;
    expect(transport.call.mock.calls.length).toBeLessThanOrEqual(3);
    const polls = transport.call.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(transport.call.mock.calls.length).toBe(polls);
  });

  it.each([NaN, 0, -5, Infinity])('falls back to the kind cap for a host budget of %s', async budget => {
    const transport = mockTransport(async () => json(200, { status: 'pending' }));
    const p = run(
      waitForJob,
      { jobs: [JOB], max_wait_seconds: 900 },
      makeCtx({ transport, kind: 'http', waitBudgetSeconds: budget })
    );
    await vi.advanceTimersByTimeAsync(25_000 + 10_000);
    const res = await p;
    expect(res.structuredContent).toMatchObject({ status: 'pending' });
    // about 12 polls in 25 s with backoff, not one per millisecond
    expect(transport.call.mock.calls.length).toBeGreaterThanOrEqual(6);
    expect(transport.call.mock.calls.length).toBeLessThan(30);
  });

  it('keeps the job pending through a transient poll error', async () => {
    const transport = mockTransport();
    transport.call
      .mockResolvedValueOnce(json(503, {}))
      .mockResolvedValueOnce(json(408, {}))
      .mockResolvedValueOnce(json(425, {}))
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(json(429, {}))
      .mockResolvedValueOnce(json(200, { status: 'approved' }));
    const p = run(waitForJob, { jobs: [JOB] }, makeCtx({ transport }));
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await p;
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { jobs: [{ job: JOB, state: 'done' }] } });
    expect(transport.call).toHaveBeenCalledTimes(6);
  });

  it('reports the last transient error when the budget ends', async () => {
    const transport = mockTransport(async () => json(503, {}));
    const p = run(waitForJob, { jobs: [JOB], max_wait_seconds: 3 }, makeCtx({ transport }));
    await vi.advanceTimersByTimeAsync(4000);
    const res = await p;
    expect(res.structuredContent).toMatchObject({
      status: 'pending',
      result: { jobs: [{ state: 'pending', error: expect.stringMatching(/503/) }] },
    });
  });

  it('returns pending at the budget when a poll never settles, and aborts its signal', async () => {
    let signal: AbortSignal | undefined;
    const transport = mockTransport(async (_op, req) => {
      signal = req?.signal;
      return new Promise(() => {});
    });
    const p = run(waitForJob, { jobs: [JOB], max_wait_seconds: 3 }, makeCtx({ transport }));
    await vi.advanceTimersByTimeAsync(3000);
    const res = await p;
    expect(res.structuredContent).toMatchObject({ status: 'pending' });
    expect(signal?.aborted).toBe(true);
  });

  it('records a definitive refusal as failed', async () => {
    const transport = mockTransport(async () => json(403, {}));
    const res = await run(waitForJob, { jobs: [JOB] }, makeCtx({ transport }));
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { jobs: [{ state: 'failed' }] } });
  });

  it('omits internal missing-job metadata from both representations', async () => {
    const transport = mockTransport(async () => json(404, {}));
    const res = await run(waitForJob, { jobs: [JOB] }, makeCtx({ transport }));
    const expected = {
      status: 'done',
      result: { jobs: [{ job: JOB, state: 'failed', error: 'Confirmation not found or already expired.' }] },
    };
    expect(res.structuredContent).toEqual(expected);
    expect(res.content).toEqual([{ type: 'text', text: JSON.stringify(expected) }]);
  });

  it.each([
    ['failed', 'failed'],
    ['declined', 'failed'],
    ['expired', 'failed'],
    ['withdrawn', 'cancelled'],
    ['approved', 'done'],
  ])('maps a %s confirmation to %s', async (status, state) => {
    const transport = mockTransport(async () => json(200, { status }));
    const res = await run(waitForJob, { jobs: [JOB] }, makeCtx({ transport }));
    expect(res.structuredContent).toMatchObject({ result: { jobs: [{ job: JOB, state }] } });
  });

  it("passes on the server's reason for a failed confirmation", async () => {
    const transport = mockTransport(async () => json(200, { status: 'failed', error: 'The key was revoked' }));
    const res = await run(waitForJob, { jobs: [JOB] }, makeCtx({ transport }));
    expect(res.structuredContent).toMatchObject({
      result: { jobs: [{ state: 'failed', error: 'Confirmation failed. The key was revoked' }] },
    });
  });

  it("passes on the server's error code so a stale action can be told from a revoked key", async () => {
    const transport = mockTransport(async () =>
      json(200, { status: 'failed', error: 'The page changed', error_code: 'confirmation_stale' })
    );
    const res = await run(waitForJob, { jobs: [JOB] }, makeCtx({ transport }));
    expect(res.structuredContent).toMatchObject({
      result: { jobs: [{ state: 'failed', error: 'Confirmation failed. The page changed (confirmation_stale)' }] },
    });
  });

  it('keeps an executing confirmation pending', async () => {
    const transport = mockTransport(async () => json(200, { status: 'executing' }));
    const p = run(waitForJob, { jobs: [JOB], max_wait_seconds: 2 }, makeCtx({ transport }));
    await vi.advanceTimersByTimeAsync(3000);
    const res = await p;
    expect(res.structuredContent).toMatchObject({ status: 'pending', result: { jobs: [{ state: 'pending' }] } });
  });

  it('reports an unknown kind as an error', async () => {
    const res = await run(waitForJob, { jobs: ['video_job:abc'] });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/Unknown job/);
  });

  it.each(['constructor:abc', '__proto__:abc', 'toString:abc'])('treats %s as an unknown job kind', async job => {
    const res = await run(waitForJob, { jobs: [job] });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/Unknown job/);
  });

  it('never calls the transport for a malformed id', async () => {
    const transport = mockTransport();
    for (const bad of [
      'confirmation:..',
      'confirmation:',
      'confirmation:xyz',
      'confirmation:0123456789abcdef01234567',
      'confirmation',
      ':abc',
    ]) {
      const res = await run(waitForJob, { jobs: [JOB, bad] }, makeCtx({ transport }));
      expect(res.isError).toBe(true);
    }
    expect(transport.call).not.toHaveBeenCalled();
  });
});

describe('stop_job', () => {
  it('withdraws a confirmation', async () => {
    const transport = mockTransport(async () => json(204, undefined));
    const res = await stopJob.handler({ job: JOB }, makeCtx({ transport }));
    expect(transport.call).toHaveBeenCalledWith('withdrawMcpConfirmation', {
      params: { id: ID },
      signal: expect.any(AbortSignal),
    });
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { state: 'cancelled' } });
  });

  it('reports not_found for a confirmation that no longer exists', async () => {
    const res = await stopJob.handler({ job: JOB }, makeCtx({ transport: mockTransport(async () => json(404, {})) }));
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { state: 'not_found' } });
  });

  it('reports not_found for a confirmation that was already answered', async () => {
    const res = await stopJob.handler({ job: JOB }, makeCtx({ transport: mockTransport(async () => json(409, {})) }));
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { state: 'not_found' } });
  });

  it('returns an error at the host budget when the withdraw never settles', async () => {
    const transport = mockTransport(async () => new Promise(() => {}));
    const p = stopJob.handler({ job: JOB }, makeCtx({ transport, kind: 'stdio', waitBudgetSeconds: 10 }));
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await p;
    expect(res.isError).toBe(true);
  });

  it('says an image cancel is only requested, may still be charged, and may report cancelled again', async () => {
    const IMAGE_JOB = 'image_job:65a0000000000000000000aa';
    const transport = mockTransport(async () => json(200, { state: 'running' }));
    const res = await stopJob.handler({ job: IMAGE_JOB }, makeCtx({ transport }));
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { job: IMAGE_JOB, state: 'cancelled', note: IMAGE_STOP_NOTE },
    });
    expect(IMAGE_STOP_NOTE).toMatch(/^Cancel requested\./);
    expect(IMAGE_STOP_NOTE).toMatch(/can still complete and be charged/);
    expect(IMAGE_STOP_NOTE).toMatch(/again .* reports cancelled again/);
    expect(stopJob.description).toMatch(/a cancel is requested/);
    expect(stopJob.description).toMatch(/can still complete and be charged/);
  });

  it('adds no note to a withdrawn confirmation', async () => {
    const res = await stopJob.handler({ job: JOB }, makeCtx({ transport: mockTransport(async () => json(204)) }));
    expect((res.structuredContent as { result: object }).result).not.toHaveProperty('note');
  });

  it('rejects a bad id without a transport call', async () => {
    const transport = mockTransport();
    const res = await stopJob.handler({ job: 'confirmation:../x' }, makeCtx({ transport }));
    expect(res.isError).toBe(true);
    expect(transport.call).not.toHaveBeenCalled();
  });
});
