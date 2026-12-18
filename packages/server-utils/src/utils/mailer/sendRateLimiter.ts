/**
 * Paces mail across every worker to the `emailSendRatePerSecond` admin setting through one shared
 * slot row per key in the Cache collection (cacheRepository.reserveRateSlot). The email-send worker
 * holds the hard cap in front of the transport; the campaign batch worker paces its publishes on a
 * separate key so a large campaign queues behind the cap instead of piling into event retries.
 */
import { adminSettingsRepository, cacheRepository } from '@bike4mind/database';

export const EMAIL_SEND_RATE_KEY = 'email-send-rate';
export const EMAIL_PUBLISH_RATE_KEY = 'email-publish-rate';
export const DEFAULT_EMAIL_SEND_RATE_PER_SECOND = 10;
const RATE_CACHE_MS = 30_000;

export interface RateSlotStore {
  reserveRateSlot(key: string, intervalMs: number, maxWaitMs: number): Promise<{ granted: boolean; waitMs: number }>;
}

export class SendRateDeferredError extends Error {
  constructor(key: string, maxWaitMs: number) {
    super(`No ${key} slot within ${maxWaitMs}ms; the send is deferred for a retry`);
    this.name = 'SendRateDeferredError';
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
 * Waits for this caller's slot on `key`. Throws SendRateDeferredError, having taken no slot, when
 * the next free slot is further out than `maxWaitMs`. Resolves with the milliseconds waited.
 */
export async function acquireSendSlot(options: {
  key: string;
  maxWaitMs: number;
  ratePerSec?: number;
  store?: RateSlotStore;
  sleep?: (ms: number) => Promise<void>;
}): Promise<number> {
  const rate = normalizeSendRate(options.ratePerSec ?? (await readSendRatePerSecond()));
  // Rounded up so slots never sit closer together than the configured rate allows.
  const intervalMs = Math.ceil(1000 / rate);
  const store = options.store ?? cacheRepository;
  const { granted, waitMs } = await store.reserveRateSlot(options.key, intervalMs, options.maxWaitMs);
  if (!granted) throw new SendRateDeferredError(options.key, options.maxWaitMs);
  if (waitMs > 0) await (options.sleep ?? defaultSleep)(waitMs);
  return waitMs;
}
