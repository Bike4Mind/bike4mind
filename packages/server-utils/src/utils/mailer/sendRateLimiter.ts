/**
 * Paces mail across every worker to the `emailSendRatePerSecond` admin setting through one shared
 * slot row per key in the Cache collection (cacheRepository.reserveRateSlot). The email-send worker
 * holds the hard cap in front of the transport; the campaign batch worker paces its publishes on a
 * separate key at CAMPAIGN_RATE_SHARE of the cap, so the rest stays free for transactional mail
 * (sign-in codes) while a campaign runs.
 */
import { adminSettingsRepository, cacheRepository } from '@bike4mind/database';

export const EMAIL_SEND_RATE_KEY = 'email-send-rate';
export const EMAIL_PUBLISH_RATE_KEY = 'email-publish-rate';
export const DEFAULT_EMAIL_SEND_RATE_PER_SECOND = 10;
/** Fraction of the send cap campaign publishes may use; the remainder is headroom for transactional mail. */
export const CAMPAIGN_RATE_SHARE = 0.8;
const RATE_CACHE_MS = 30_000;

export interface RateSlotStore {
  reserveRateSlot(key: string, intervalMs: number, maxWaitMs: number): Promise<{ granted: boolean; waitMs: number }>;
}

export class SendRateDeferredError extends Error {
  /** How far out (ms) the next free slot was when the caller gave up: a hint for when to retry. */
  readonly nextSlotInMs: number;
  constructor(key: string, maxWaitMs: number, nextSlotInMs = 0) {
    super(`No ${key} slot within ${maxWaitMs}ms; the send is deferred for a retry`);
    this.name = 'SendRateDeferredError';
    this.nextSlotInMs = nextSlotInMs;
  }
}

let cachedRate: { value: number; at: number } | null = null;

export function normalizeSendRate(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_EMAIL_SEND_RATE_PER_SECOND;
}

/** The configured rate, re-read at most every 30s per process. */
export async function readSendRatePerSecond(now = Date.now()): Promise<number> {
  if (cachedRate && now - cachedRate.at < RATE_CACHE_MS) return cachedRate.value;
  const value = normalizeSendRate(await adminSettingsRepository.getSettingsValue('emailSendRatePerSecond'));
  cachedRate = { value, at: now };
  return value;
}

export function resetSendRateCache(): void {
  cachedRate = null;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Waits for this caller's slot on `key`, at `rateShare` (default 1) of the configured rate. A slot is
 * only taken when it is at most `maxWaitMs` out; with `retryForMs`, the caller keeps asking for up to
 * that long before giving up, so it never holds a slot further ahead than `maxWaitMs`. Throws
 * SendRateDeferredError, having taken no slot, on giving up. Resolves with the milliseconds waited.
 */
export async function acquireSendSlot(options: {
  key: string;
  maxWaitMs: number;
  retryForMs?: number;
  rateShare?: number;
  ratePerSec?: number;
  store?: RateSlotStore;
  sleep?: (ms: number) => Promise<void>;
}): Promise<number> {
  const rate = normalizeSendRate(options.ratePerSec ?? (await readSendRatePerSecond())) * (options.rateShare ?? 1);
  // Rounded up so slots never sit closer together than the configured rate allows.
  const intervalMs = Math.ceil(1000 / rate);
  const store = options.store ?? cacheRepository;
  const sleep = options.sleep ?? defaultSleep;
  let retryBudgetMs = options.retryForMs ?? 0;
  let waitedMs = 0;
  for (;;) {
    const { granted, waitMs } = await store.reserveRateSlot(options.key, intervalMs, options.maxWaitMs);
    if (granted) {
      if (waitMs > 0) await sleep(waitMs);
      return waitedMs + waitMs;
    }
    if (retryBudgetMs <= 0) throw new SendRateDeferredError(options.key, options.maxWaitMs, waitMs);
    // Sleep until the next slot would fall inside the horizon, at least one interval.
    const pauseMs = Math.min(retryBudgetMs, Math.max(intervalMs, waitMs - options.maxWaitMs));
    await sleep(pauseMs);
    waitedMs += pauseMs;
    retryBudgetMs -= pauseMs;
  }
}
