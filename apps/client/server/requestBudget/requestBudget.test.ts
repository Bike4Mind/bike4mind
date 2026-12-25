import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRemainingRequestTimeMs, withRequestBudget } from './requestBudget.mjs';
import { wrapRequestBudget } from '../../open-next/requestBudgetWrapper.mjs';

afterEach(() => vi.restoreAllMocks());

describe('invocation request budget', () => {
  it('uses remaining Lambda runtime before work and consumes elapsed time', async () => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const getRemainingTimeInMillis = vi.fn(() => {
      now += 25;
      return 1000;
    });
    await withRequestBudget({ getRemainingTimeInMillis }, async () => {
      expect(getRemainingRequestTimeMs()).toBe(975);
      now += 500;
      expect(getRemainingRequestTimeMs()).toBe(475);
      now += 1000;
      expect(getRemainingRequestTimeMs()).toBe(0);
    });
    expect(getRemainingTimeInMillis).toHaveBeenCalledTimes(1);
    expect(getRemainingRequestTimeMs()).toBeUndefined();
  });

  it.each([
    undefined,
    null,
    {},
    { getRemainingTimeInMillis: () => undefined },
    ...[0, -1, NaN, Infinity, '60000'].map(value => ({ getRemainingTimeInMillis: () => value })),
    {
      getRemainingTimeInMillis: () => {
        throw new Error('context unavailable');
      },
    },
  ])('fails closed for an unavailable or invalid context: %s', async context => {
    const callback = vi.fn(() => {
      expect(getRemainingRequestTimeMs()).toBeUndefined();
      return 'transcript';
    });
    expect(await withRequestBudget(context, callback)).toBe('transcript');
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('keeps concurrent invocations isolated and clears warm reuse', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const first = withRequestBudget({ getRemainingTimeInMillis: () => 100 }, async () => {
      await gate;
      expect(getRemainingRequestTimeMs()).toBe(100);
    });
    await withRequestBudget({ getRemainingTimeInMillis: () => 200 }, async () => {
      expect(getRemainingRequestTimeMs()).toBe(200);
      release();
      await first;
      expect(getRemainingRequestTimeMs()).toBe(200);
    });
    await withRequestBudget(undefined, () => expect(getRemainingRequestTimeMs()).toBeUndefined());
  });

  it.each(['return', 'throw', 'reject'])('invalidates background descendants after %s', async mode => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let descendant!: Promise<number | undefined>;
    const failure = new Error('delegate failure');
    const result = withRequestBudget({ getRemainingTimeInMillis: () => 10000 }, () => {
      descendant = gate.then(getRemainingRequestTimeMs);
      if (mode === 'throw') throw failure;
      if (mode === 'reject') return Promise.reject(failure);
      return 'ok';
    });
    if (mode === 'return') expect(await result).toBe('ok');
    else await expect(result).rejects.toBe(failure);
    release();
    expect(await descendant).toBeUndefined();
  });

  it('captures before the delegate and preserves wrapper flags and invocation arguments', async () => {
    const event = { headers: { 'x-request-deadline': '999999999999999' } };
    const context = { getRemainingTimeInMillis: vi.fn(() => 1000) };
    const extra = {};
    const result = {};
    const handler = vi.fn((receivedEvent, receivedContext, receivedExtra) => {
      expect(context.getRemainingTimeInMillis).toHaveBeenCalledTimes(1);
      expect(getRemainingRequestTimeMs()).toBeLessThanOrEqual(1000);
      expect([receivedEvent, receivedContext, receivedExtra]).toEqual([event, context, extra]);
      return result;
    });
    const delegate = { name: 'aws-lambda', supportStreaming: false, wrapper: vi.fn(async () => handler) };
    const wrapped = wrapRequestBudget(delegate);
    const converter = {};
    const server = {};
    const invoke = await wrapped.wrapper(server, converter);
    expect(wrapped.name).toBe(delegate.name);
    expect(wrapped.supportStreaming).toBe(false);
    expect(delegate.wrapper).toHaveBeenCalledWith(server, converter);
    expect(await invoke(event, context, extra)).toBe(result);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
