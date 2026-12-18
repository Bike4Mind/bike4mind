import { describe, expect, it, vi } from 'vitest';
import type { BobRun, BobRunChangedEvent } from '@shared/bob';
import { BobApiError, type BobApiClient } from './BobApiClient';
import { BobRunPoller } from './BobRunPoller';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

function runAt(done: number, status: BobRun['status'] = 'reading'): BobRun {
  return {
    runId: RUN_ID,
    url: 'https://acme.io',
    status,
    progress: { done, total: 5 },
    createdAt: '2026-12-17T00:00:00.000Z',
    appPath: `/bob/run/${RUN_ID}`,
  };
}

/** A client whose reads answer from `answers` in order, tracking how many are in flight at once. */
function scriptedClient(answers: Array<BobRun | Error>) {
  let inFlight = 0;
  let maxInFlight = 0;
  const getRun = vi.fn(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 1));
    inFlight -= 1;
    const next = answers.shift();
    if (!next) return runAt(4);
    if (next instanceof Error) throw next;
    return next;
  });
  return { client: { getRun } as unknown as BobApiClient, getRun, maxInFlight: () => maxInFlight };
}

function pollerWith(options: { sleep?: (ms: number, signal: AbortSignal) => Promise<void>; timeoutMs?: number } = {}) {
  const events: BobRunChangedEvent[] = [];
  let clock = 0;
  const poller = new BobRunPoller({
    send: event => events.push(event),
    interval: () => 1_000,
    sleep:
      options.sleep ??
      (async ms => {
        clock += ms;
      }),
    now: () => clock,
    timeoutMs: options.timeoutMs,
  });
  return { poller, events };
}

describe('BobRunPoller', () => {
  it('chains reads one at a time and pushes each change once, then the settled run', async () => {
    const { client, getRun, maxInFlight } = scriptedClient([runAt(1), runAt(1), runAt(3), runAt(5, 'ok')]);
    const { poller, events } = pollerWith();

    await poller.watch(RUN_ID, client);

    expect(getRun).toHaveBeenCalledTimes(4);
    expect(maxInFlight()).toBe(1);
    expect(events.map(event => [event.run?.progress?.done, event.stopped?.reason])).toEqual([
      [1, undefined],
      [3, undefined],
      [5, 'settled'],
    ]);
    expect(poller.isWatching(RUN_ID)).toBe(false);
  });

  it('keeps one loop when the same run is watched twice', async () => {
    const { client, getRun, maxInFlight } = scriptedClient([runAt(1), runAt(2), runAt(5, 'failed')]);
    const { poller } = pollerWith();

    const first = poller.watch(RUN_ID, client);
    const second = poller.watch(RUN_ID, client);
    await Promise.all([first, second]);

    expect(getRun).toHaveBeenCalledTimes(3);
    expect(maxInFlight()).toBe(1);
  });

  it('stops on a 401', async () => {
    const signedOut = new BobApiError('signed-out', 'You are signed out.', 401);
    const { client, getRun } = scriptedClient([runAt(1), signedOut]);
    const { poller, events } = pollerWith();

    await poller.watch(RUN_ID, client);

    expect(getRun).toHaveBeenCalledTimes(2);
    expect(events.at(-1)?.stopped).toEqual({ reason: 'signed-out', error: 'You are signed out.' });
  });

  it('stops when the server has no Bob, and when the run is gone', async () => {
    const gone = scriptedClient([new BobApiError('unavailable', 'Bob is not available on this server.', 404)]);
    const a = pollerWith();
    await a.poller.watch(RUN_ID, gone.client);
    expect(a.events.at(-1)?.stopped?.reason).toBe('unavailable');

    const missing = scriptedClient([new BobApiError('failed', 'Run not found.', 404)]);
    const b = pollerWith();
    await b.poller.watch(RUN_ID, missing.client);
    expect(b.events.at(-1)?.stopped).toEqual({ reason: 'failed', error: 'Run not found.' });
  });

  it('retries a passing failure and gives up after repeated ones', async () => {
    const blip = new BobApiError('failed', 'Reading the run failed with HTTP 502.', 502);
    const { client, getRun } = scriptedClient([blip, runAt(5, 'ok')]);
    const a = pollerWith();
    await a.poller.watch(RUN_ID, client);
    expect(getRun).toHaveBeenCalledTimes(2);
    expect(a.events.at(-1)?.stopped?.reason).toBe('settled');

    const always = scriptedClient(Array.from({ length: 10 }, () => blip));
    const b = pollerWith();
    await b.poller.watch(RUN_ID, always.client);
    expect(always.getRun).toHaveBeenCalledTimes(5);
    expect(b.events.at(-1)?.stopped?.reason).toBe('failed');
  });

  it('stops every watch on sign-out and on an account switch, with no read after', async () => {
    for (const reason of ['signed-out', 'account-switched'] as const) {
      const { client, getRun } = scriptedClient([]);
      let wake: (() => void) | undefined;
      const { poller, events } = pollerWith({
        sleep: (_ms, signal) =>
          new Promise(resolve => {
            wake = () => resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      });

      const done = poller.watch(RUN_ID, client);
      await vi.waitFor(() => expect(wake).toBeDefined());
      poller.stopAll(reason);
      await done;

      expect(getRun).toHaveBeenCalledTimes(1);
      expect(events.at(-1)).toEqual({ runId: RUN_ID, stopped: { reason } });
      expect(poller.isWatching(RUN_ID)).toBe(false);
    }
  });

  it('stops at the timeout', async () => {
    const { client } = scriptedClient([]);
    const { poller, events } = pollerWith({ timeoutMs: 3_000 });
    await poller.watch(RUN_ID, client);
    expect(events.at(-1)?.stopped?.reason).toBe('timed-out');
  });
});
