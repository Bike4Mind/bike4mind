import { describe, expect, it, vi } from 'vitest';
import type { BobComparison, BobComparisonChangedEvent, BobRun } from '@shared/bob';
import { BobApiError, type BobApiClient } from './BobApiClient';
import { BobComparisonPoller } from './BobComparisonPoller';

const COMPARISON_ID = '2d9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

function side(url: string, status: BobRun['status'] = 'reading', done = 1): BobRun {
  return {
    runId: url,
    url,
    status,
    progress: { done, total: 5 },
    createdAt: '2026-12-17T00:00:00.000Z',
    appPath: `/bob/run/${url}`,
  };
}

function comparison(
  status: BobComparison['status'],
  you: BobRun | null,
  them: BobRun | null,
  summaryMarkdown: string | null = null
): BobComparison {
  return { comparisonId: COMPARISON_ID, status, you, them, summaryMarkdown, appPath: `/bob?compare=${COMPARISON_ID}` };
}

function scriptedClient(answers: Array<BobComparison | Error>, fallback?: BobComparison) {
  let inFlight = 0;
  let maxInFlight = 0;
  const getComparison = vi.fn(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 1));
    inFlight -= 1;
    const next = answers.shift();
    if (!next) return fallback ?? comparison('reading', side('a.io'), side('b.io'));
    if (next instanceof Error) throw next;
    return next;
  });
  return { client: { getComparison } as unknown as BobApiClient, getComparison, maxInFlight: () => maxInFlight };
}

function pollerWith(
  options: {
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    timeoutMs?: number;
    writeUpWaitMs?: number;
  } = {}
) {
  const events: BobComparisonChangedEvent[] = [];
  let clock = 0;
  const poller = new BobComparisonPoller({
    send: event => events.push(event),
    interval: () => 1_000,
    sleep:
      options.sleep ??
      (async ms => {
        clock += ms;
      }),
    now: () => clock,
    timeoutMs: options.timeoutMs,
    writeUpWaitMs: options.writeUpWaitMs,
  });
  return { poller, events };
}

describe('BobComparisonPoller', () => {
  it('follows both sides one read at a time, and settles once the write-up lands', async () => {
    const { client, getComparison, maxInFlight } = scriptedClient([
      comparison('reading', side('a.io'), side('b.io')),
      comparison('reading', side('a.io', 'reading', 3), side('b.io')),
      comparison('ok', side('a.io', 'ok', 5), side('b.io', 'ok', 5)),
      comparison('ok', side('a.io', 'ok', 5), side('b.io', 'ok', 5), '## Write-up'),
    ]);
    const { poller, events } = pollerWith();

    await poller.watch(COMPARISON_ID, client);

    expect(getComparison).toHaveBeenCalledTimes(4);
    expect(maxInFlight()).toBe(1);
    expect(events.map(event => [event.comparison?.status, event.stopped?.reason])).toEqual([
      ['reading', undefined],
      ['reading', undefined],
      ['ok', undefined],
      ['ok', 'settled'],
    ]);
    expect(events.at(-1)?.comparison?.summaryMarkdown).toBe('## Write-up');
    expect(poller.isWatching(COMPARISON_ID)).toBe(false);
  });

  it('pushes one side failing while the other keeps reading, then settles without a write-up', async () => {
    const { client } = scriptedClient([
      comparison('reading', side('a.io', 'failed'), side('b.io')),
      comparison('ok', side('a.io', 'failed'), side('b.io', 'ok', 5)),
    ]);
    const { poller, events } = pollerWith();

    await poller.watch(COMPARISON_ID, client);

    expect(events[0].comparison?.you?.status).toBe('failed');
    expect(events[0].comparison?.them?.status).toBe('reading');
    expect(events.at(-1)?.stopped?.reason).toBe('settled');
  });

  it('settles without the write-up once its wait runs out', async () => {
    const done = comparison('ok', side('a.io', 'ok', 5), side('b.io', 'ok', 5));
    const { client, getComparison } = scriptedClient([], done);
    const { poller, events } = pollerWith({ writeUpWaitMs: 3_000 });

    await poller.watch(COMPARISON_ID, client);

    expect(getComparison).toHaveBeenCalledTimes(4);
    expect(events.at(-1)).toMatchObject({ comparison: { status: 'ok' }, stopped: { reason: 'settled' } });
  });

  it('keeps one loop when the same comparison is watched twice', async () => {
    const { client, getComparison, maxInFlight } = scriptedClient([
      comparison('reading', side('a.io'), side('b.io')),
      comparison('failed', side('a.io', 'failed'), side('b.io', 'failed')),
    ]);
    const { poller } = pollerWith();
    await Promise.all([poller.watch(COMPARISON_ID, client), poller.watch(COMPARISON_ID, client)]);
    expect(getComparison).toHaveBeenCalledTimes(2);
    expect(maxInFlight()).toBe(1);
  });

  it('stops on a 401, on an unavailable server, and on a missing comparison', async () => {
    const a = pollerWith();
    await a.poller.watch(
      COMPARISON_ID,
      scriptedClient([new BobApiError('signed-out', 'You are signed out.', 401)]).client
    );
    expect(a.events.at(-1)?.stopped).toEqual({ reason: 'signed-out', error: 'You are signed out.' });

    const b = pollerWith();
    await b.poller.watch(
      COMPARISON_ID,
      scriptedClient([new BobApiError('unavailable', 'Bob is not available on this server.', 404)]).client
    );
    expect(b.events.at(-1)?.stopped?.reason).toBe('unavailable');

    const c = pollerWith();
    await c.poller.watch(
      COMPARISON_ID,
      scriptedClient([new BobApiError('failed', 'Comparison not found.', 404)]).client
    );
    expect(c.events.at(-1)?.stopped).toEqual({ reason: 'failed', error: 'Comparison not found.' });
  });

  it('gives up after repeated failures', async () => {
    const blip = new BobApiError('failed', 'Reading the comparison failed with HTTP 502.', 502);
    const always = scriptedClient(Array.from({ length: 10 }, () => blip));
    const { poller, events } = pollerWith();
    await poller.watch(COMPARISON_ID, always.client);
    expect(always.getComparison).toHaveBeenCalledTimes(5);
    expect(events.at(-1)?.stopped?.reason).toBe('failed');
  });

  it('stops on unwatch and on an account switch, with no read after', async () => {
    for (const stopWith of ['unwatch', 'account-switched'] as const) {
      const { client, getComparison } = scriptedClient([]);
      let slept = false;
      const { poller, events } = pollerWith({
        sleep: (_ms, signal) =>
          new Promise(resolve => {
            slept = true;
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      });
      const done = poller.watch(COMPARISON_ID, client);
      await vi.waitFor(() => expect(slept).toBe(true));
      if (stopWith === 'unwatch') poller.unwatch(COMPARISON_ID);
      else poller.stopAll('account-switched');
      await done;
      expect(getComparison).toHaveBeenCalledTimes(1);
      expect(events.at(-1)?.stopped?.reason).toBe(stopWith === 'unwatch' ? 'unwatched' : 'account-switched');
      expect(poller.isWatching(COMPARISON_ID)).toBe(false);
    }
  });

  it('stops at the timeout', async () => {
    const { client } = scriptedClient([]);
    const { poller, events } = pollerWith({ timeoutMs: 3_000 });
    await poller.watch(COMPARISON_ID, client);
    expect(events.at(-1)?.stopped?.reason).toBe('timed-out');
  });
});
