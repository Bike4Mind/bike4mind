import type { BobPollStopReason, BobRun, BobRunChangedEvent } from '@shared/bob';
import { BobApiError, type BobApiClient } from './BobApiClient';

/** A read takes about 1 to 5 minutes; past this the run is left for the user to reopen. */
const WATCH_TIMEOUT_MS = 20 * 60_000;
const MAX_CONSECUTIVE_FAILURES = 5;

export interface BobRunPollerDeps {
  send: (event: BobRunChangedEvent) => void;
  /** Wait before the next read, given how long the watch has run (ms). */
  interval?: (elapsedMs: number) => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
}

interface Watch {
  controller: AbortController;
  done: Promise<void>;
}

export function defaultBobPollInterval(elapsedMs: number): number {
  if (elapsedMs < 30_000) return 2_000;
  if (elapsedMs < 120_000) return 4_000;
  return 8_000;
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Follows Bob runs one request at a time: each read starts only after the previous one answered
 * and the interval passed, so a slow server never has two reads of one run in flight. A change
 * is pushed as it is seen; the loop ends on settle, a 401, an unavailable server, repeated
 * failures, the timeout, or stopAll (sign-out, account switch).
 */
export class BobRunPoller {
  private readonly watches = new Map<string, Watch>();
  private readonly interval: (elapsedMs: number) => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(private readonly deps: BobRunPollerDeps) {
    this.interval = deps.interval ?? defaultBobPollInterval;
    this.sleep = deps.sleep ?? abortableSleep;
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? WATCH_TIMEOUT_MS;
  }

  isWatching(runId: string): boolean {
    return this.watches.has(runId);
  }

  /**
   * Start following a run with a client bound to the session that asked; a run already followed
   * keeps its one loop. Resolves when the loop ends.
   */
  watch(runId: string, client: BobApiClient): Promise<void> {
    const existing = this.watches.get(runId);
    if (existing) return existing.done;
    const controller = new AbortController();
    const watch: Watch = { controller, done: Promise.resolve() };
    this.watches.set(runId, watch);
    watch.done = this.loop(runId, client, controller.signal).finally(() => {
      if (this.watches.get(runId) === watch) this.watches.delete(runId);
    });
    return watch.done;
  }

  unwatch(runId: string): void {
    this.stop(runId, 'unwatched');
  }

  stopAll(reason: BobPollStopReason): void {
    for (const runId of [...this.watches.keys()]) this.stop(runId, reason);
  }

  private stop(runId: string, reason: BobPollStopReason, error?: string): void {
    const watch = this.watches.get(runId);
    if (!watch) return;
    this.watches.delete(runId);
    watch.controller.abort();
    this.deps.send({ runId, stopped: { reason, ...(error ? { error } : {}) } });
  }

  private async loop(runId: string, client: BobApiClient, signal: AbortSignal): Promise<void> {
    const started = this.now();
    let last: string | undefined;
    let failures = 0;
    while (!signal.aborted) {
      let run: BobRun;
      try {
        run = await client.getRun(runId, signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        const failure = error instanceof BobApiError ? error : new BobApiError('failed', 'Reading the run failed.');
        if (failure.kind === 'signed-out') return this.stop(runId, 'signed-out', failure.message);
        if (failure.kind === 'unavailable') return this.stop(runId, 'unavailable', failure.message);
        if (failure.status === 404 || ++failures >= MAX_CONSECUTIVE_FAILURES) {
          return this.stop(runId, 'failed', failure.message);
        }
        await this.sleep(Math.max(this.interval(this.now() - started), failure.retryAfterMs ?? 0), signal);
        continue;
      }
      if (signal.aborted) return;
      const fingerprint = JSON.stringify(run);
      if (run.status !== 'reading') {
        this.watches.delete(runId);
        this.deps.send({ runId, run, stopped: { reason: 'settled' } });
        return;
      }
      if (fingerprint !== last) {
        last = fingerprint;
        this.deps.send({ runId, run });
      }
      const elapsed = this.now() - started;
      if (elapsed >= this.timeoutMs) return this.stop(runId, 'timed-out');
      await this.sleep(this.interval(elapsed), signal);
    }
  }
}
