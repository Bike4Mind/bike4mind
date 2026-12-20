import {
  bobComparisonAwaitsWriteUp,
  type BobComparison,
  type BobComparisonChangedEvent,
  type BobPollStopReason,
} from '@shared/bob';
import { BobApiError, type BobApiClient } from './BobApiClient';
import { abortableSleep, defaultBobPollInterval } from './BobRunPoller';

/** Two reads run side by side, so this allows a little longer than a single read's watch. */
const WATCH_TIMEOUT_MS = 25 * 60_000;
/** Bob may take a few minutes after both sides settle to write the two up; past this, settle without it. */
const WRITE_UP_WAIT_MS = 6 * 60_000;
const MAX_CONSECUTIVE_FAILURES = 5;

export interface BobComparisonPollerDeps {
  send: (event: BobComparisonChangedEvent) => void;
  interval?: (elapsedMs: number) => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  writeUpWaitMs?: number;
}

interface Watch {
  controller: AbortController;
  done: Promise<void>;
}

/**
 * Follows comparisons one request at a time, as BobRunPoller follows runs. One read of the comparison
 * carries both sides, so a side failing is pushed while the other keeps reading. The loop ends once
 * both sides settled and the write-up landed (or its wait ran out), or on a 401, an unavailable
 * server, repeated failures, the timeout, or stopAll.
 */
export class BobComparisonPoller {
  private readonly watches = new Map<string, Watch>();
  private readonly interval: (elapsedMs: number) => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly writeUpWaitMs: number;

  constructor(private readonly deps: BobComparisonPollerDeps) {
    this.interval = deps.interval ?? defaultBobPollInterval;
    this.sleep = deps.sleep ?? abortableSleep;
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? WATCH_TIMEOUT_MS;
    this.writeUpWaitMs = deps.writeUpWaitMs ?? WRITE_UP_WAIT_MS;
  }

  isWatching(comparisonId: string): boolean {
    return this.watches.has(comparisonId);
  }

  watch(comparisonId: string, client: BobApiClient): Promise<void> {
    const existing = this.watches.get(comparisonId);
    if (existing) return existing.done;
    const controller = new AbortController();
    const watch: Watch = { controller, done: Promise.resolve() };
    this.watches.set(comparisonId, watch);
    watch.done = this.loop(comparisonId, client, controller.signal).finally(() => {
      if (this.watches.get(comparisonId) === watch) this.watches.delete(comparisonId);
    });
    return watch.done;
  }

  unwatch(comparisonId: string): void {
    this.stop(comparisonId, 'unwatched');
  }

  stopAll(reason: BobPollStopReason): void {
    for (const comparisonId of [...this.watches.keys()]) this.stop(comparisonId, reason);
  }

  private stop(comparisonId: string, reason: BobPollStopReason, error?: string): void {
    const watch = this.watches.get(comparisonId);
    if (!watch) return;
    this.watches.delete(comparisonId);
    watch.controller.abort();
    this.deps.send({ comparisonId, stopped: { reason, ...(error ? { error } : {}) } });
  }

  private async loop(comparisonId: string, client: BobApiClient, signal: AbortSignal): Promise<void> {
    const started = this.now();
    let sidesSettledAt: number | undefined;
    let last: string | undefined;
    let failures = 0;
    while (!signal.aborted) {
      let comparison: BobComparison;
      try {
        comparison = await client.getComparison(comparisonId, signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        const failure =
          error instanceof BobApiError ? error : new BobApiError('failed', 'Reading the comparison failed.');
        if (failure.kind === 'signed-out') return this.stop(comparisonId, 'signed-out', failure.message);
        if (failure.kind === 'unavailable') return this.stop(comparisonId, 'unavailable', failure.message);
        if (failure.status === 404 || ++failures >= MAX_CONSECUTIVE_FAILURES) {
          return this.stop(comparisonId, 'failed', failure.message);
        }
        await this.sleep(Math.max(this.interval(this.now() - started), failure.retryAfterMs ?? 0), signal);
        continue;
      }
      if (signal.aborted) return;
      if (comparison.status !== 'reading') sidesSettledAt ??= this.now();
      const writeUpPending =
        bobComparisonAwaitsWriteUp(comparison) &&
        sidesSettledAt !== undefined &&
        this.now() - sidesSettledAt < this.writeUpWaitMs;
      if (comparison.status !== 'reading' && !writeUpPending) {
        this.watches.delete(comparisonId);
        this.deps.send({ comparisonId, comparison, stopped: { reason: 'settled' } });
        return;
      }
      const fingerprint = JSON.stringify(comparison);
      if (fingerprint !== last) {
        last = fingerprint;
        this.deps.send({ comparisonId, comparison });
      }
      const elapsed = this.now() - started;
      if (elapsed >= this.timeoutMs) return this.stop(comparisonId, 'timed-out');
      await this.sleep(this.interval(elapsed), signal);
    }
  }
}
