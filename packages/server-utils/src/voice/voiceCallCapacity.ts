/**
 * Platform-wide cap on open ElevenLabs voice calls (Voice v2 and realtime Voice), so a burst of
 * callers meets a friendly "busy" refusal instead of a provider error once the ElevenLabs plan's
 * concurrency is used up.
 *
 * Each admitted call holds a lease in the shared cache semaphore (CacheRepository.tryAcquireLease,
 * the same one that slots ElevenLabs music and sound calls). Taking a lease is one atomic update
 * per key, so starts racing on different Lambda instances cannot both take the last slot. Each call
 * gets its own random lease id, stored on its hold (Session.voiceCallSlotId), because the cache
 * releases every lease holding an id: two calls sharing one would free each other's slot. A lease
 * is released when the call ends (POST /api/v1/voice/sessions/{id}/end) and otherwise lapses after
 * VOICE_CALL_SLOT_SECONDS, the longest a call can run at the provider, so a call that was never
 * ended (closed tab, lost network, swept hold) frees its slot without any cleanup.
 *
 * Callers: apps/client/pages/api/voice/realtime/sessions.ts and
 * apps/client/pages/api/v1/voice/sessions/index.ts, before any provider call or credit hold.
 */
import {
  HTTPError,
  PAID_PLAN_ENTITLEMENT_KEY,
  VOICE_CAPACITY_REACHED_ERROR_CODE,
  VOICE_PROVIDER_UNAVAILABLE_ERROR_CODE,
  VOICE_USER_LIMIT_ERROR_CODE,
  isFreeTierExempt,
  type ICacheRepository,
  type IUserDocument,
} from '@bike4mind/common';
import { randomUUID } from 'node:crypto';
import { VOICE_METRICS, VOICE_NAMESPACE } from '@bike4mind/infra';
import type { Logger } from '@bike4mind/observability';
import { getUserEntitlements, toEntitlementUser } from '../entitlements/index';
import { emitMetric } from '../utils/cloudwatch';
import { MAX_SESSION_SECONDS, VOICE_CONNECT_GRACE_SECONDS } from './voiceSessionLimits';

export type VoiceCallSlotStore = Pick<ICacheRepository, 'tryAcquireLease' | 'releaseLease'>;

/**
 * How long a call keeps its slot if it is never ended: the connect grace plus the agent's maximum
 * call length (both session routes refuse an agent whose max_duration_seconds exceeds
 * MAX_SESSION_SECONDS), plus a minute for the hang-up to reach us.
 */
export const VOICE_CALL_SLOT_SECONDS = VOICE_CONNECT_GRACE_SECONDS + MAX_SESSION_SECONDS + 60;

/** Seconds a refused caller is told to wait (Retry-After). */
export const VOICE_BUSY_RETRY_AFTER_SECONDS = 60;

/** The per-account cap both session routes apply before the platform cap. */
export const MAX_CONCURRENT_VOICE_CALLS_PER_USER = 2;

const ALL_CALLS_KEY = 'provider-slots:elevenlabs:voice-call';
const FREE_CALLS_KEY = 'provider-slots:elevenlabs:voice-call:free';

export type VoiceCallLimits = {
  /** voicePlatformMaxConcurrentCalls; 0 is no cap. */
  maxConcurrentCalls: number;
  /** How many of them free accounts may hold together; 0 is none. Ignored while there is no cap. */
  freeMaxConcurrentCalls: number;
};

export type VoiceCallPool = 'all' | 'free';

export type VoiceCallSlotClaim = { admitted: true } | { admitted: false; pool: VoiceCallPool; limit: number };

/** An admitted call's lease id, or null when no cap applies, and the release for a start that fails. */
export type VoiceCallAdmission = { slotId: string | null; release: () => Promise<void> };

/**
 * Takes one slot for a call. A free account takes a slot in the free pool as well as the
 * shared one, so free calls can never use more than their share.
 */
export async function claimVoiceCallSlot(
  store: VoiceCallSlotStore,
  slotId: string,
  limits: VoiceCallLimits,
  freeAccount: boolean
): Promise<VoiceCallSlotClaim> {
  const { maxConcurrentCalls } = limits;
  if (maxConcurrentCalls <= 0) return { admitted: true };
  const leaseMs = VOICE_CALL_SLOT_SECONDS * 1000;

  if (freeAccount) {
    const freeLimit = Math.min(maxConcurrentCalls, limits.freeMaxConcurrentCalls);
    if (freeLimit === 0 || !(await store.tryAcquireLease(FREE_CALLS_KEY, slotId, freeLimit, leaseMs))) {
      return { admitted: false, pool: 'free', limit: freeLimit };
    }
  }

  let admitted = false;
  try {
    admitted = await store.tryAcquireLease(ALL_CALLS_KEY, slotId, maxConcurrentCalls, leaseMs);
  } finally {
    if (freeAccount && !admitted) await store.releaseLease(FREE_CALLS_KEY, slotId);
  }
  return admitted ? { admitted: true } : { admitted: false, pool: 'all', limit: maxConcurrentCalls };
}

/** Frees a call's slot in both pools; a slot that was never taken, or already lapsed, is a no-op. */
export async function releaseVoiceCallSlot(store: VoiceCallSlotStore, slotId: string, logger: Logger): Promise<void> {
  try {
    await Promise.all([store.releaseLease(ALL_CALLS_KEY, slotId), store.releaseLease(FREE_CALLS_KEY, slotId)]);
  } catch (error) {
    // The lease lapses on its own; a failed release only holds the slot until then.
    logger.warn('[voice-capacity] failed to release a voice call slot', {
      slotId,
      err: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Whether the caller counts against the free pool. Admins and developer-tagged users never do. An
 * entitlement read that fails counts as free by default, which only matters while the free pool is
 * full; `onReadFailure: 'paid'` lets a caller that refuses free accounts outright fail open instead.
 */
export async function isFreeVoiceCaller(
  user: IUserDocument,
  logger: Logger,
  { onReadFailure = 'free' }: { onReadFailure?: 'free' | 'paid' } = {}
): Promise<boolean> {
  if (isFreeTierExempt(user)) return false;
  try {
    return !(await getUserEntitlements(toEntitlementUser(user))).includes(PAID_PLAN_ENTITLEMENT_KEY);
  } catch (error) {
    logger.warn(`[voice-capacity] entitlement read failed; counting the caller as a ${onReadFailure} account`, {
      err: error instanceof Error ? error.message : String(error),
    });
    return onReadFailure === 'free';
  }
}

// Expected: a busy refusal is the cap doing its job, so errorHandler logs it at warn, not error.
const voiceBusyError = (errorCode: string): HTTPError => {
  const error = new HTTPError(503, 'Voice is busy right now. Try again in a few minutes.', {
    errorCode,
    retryAfter: VOICE_BUSY_RETRY_AFTER_SECONDS,
  });
  error.expected = true;
  return error;
};

export const voiceCapacityReachedError = (): HTTPError => voiceBusyError(VOICE_CAPACITY_REACHED_ERROR_CODE);

export const voiceProviderUnavailableError = (): HTTPError => voiceBusyError(VOICE_PROVIDER_UNAVAILABLE_ERROR_CODE);

/**
 * Whether a provider call failed because ElevenLabs is at capacity or throttling us (429, 503).
 * Provider errors carry the HTTP `status` (ElevenLabsRequestError in @bike4mind/voice,
 * VoiceProviderHttpError in apps/client/server/voice/realtimeVoiceAgent.ts).
 */
export function isVoiceProviderBusy(error: unknown): boolean {
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  return status === 429 || status === 503;
}

/**
 * Logs a failed provider call before the route answers 503 `voice_provider_unavailable`: a provider
 * at capacity is routine at peak and logs at warn, anything else is unexpected and logs at error.
 * Upstream messages can echo provider internals, so they go to the log, never the response body.
 */
export function logVoiceProviderFailure(logger: Logger, message: string, error: unknown): void {
  const err = error instanceof Error ? error.message : String(error);
  if (isVoiceProviderBusy(error)) logger.warn(message, { err, providerBusy: true });
  else logger.error(message, { err });
}

export const voiceUserLimitError = (): HTTPError =>
  new HTTPError(
    403,
    `You already have ${MAX_CONCURRENT_VOICE_CALLS_PER_USER} voice calls open. End one to start another.`,
    { errorCode: VOICE_USER_LIMIT_ERROR_CODE }
  );

/**
 * Admits one new call under the platform cap or throws the 503 `voice_capacity_reached` refusal,
 * logging and counting it (Lumina5/Voice CallRefusedAtCapacity). Must run before the provider call
 * and the credit hold, so a refused caller is neither charged nor holding anything. The caller
 * stores `slotId` on the hold it opens, so the end route frees this call's lease and no other, and
 * runs `release` if the start fails before then.
 */
export async function admitVoiceCall(args: {
  user: IUserDocument;
  limits: VoiceCallLimits;
  store: VoiceCallSlotStore;
  logger: Logger;
  route: 'realtime' | 'v2';
}): Promise<VoiceCallAdmission> {
  const { user, limits, store, logger, route } = args;
  if (limits.maxConcurrentCalls <= 0) return { slotId: null, release: async () => {} };

  const slotId = randomUUID();
  const freeAccount =
    limits.freeMaxConcurrentCalls < limits.maxConcurrentCalls && (await isFreeVoiceCaller(user, logger));
  const claim = await claimVoiceCallSlot(store, slotId, limits, freeAccount);
  if (claim.admitted) return { slotId, release: () => releaseVoiceCallSlot(store, slotId, logger) };

  logger.warn('[voice-capacity] call refused: voice call slots are full', {
    route,
    pool: claim.pool,
    limit: claim.limit,
    userId: user.id,
  });
  void emitMetric(VOICE_NAMESPACE, VOICE_METRICS.CallRefusedAtCapacity, 1, { Pool: claim.pool }, 'Count');
  throw voiceCapacityReachedError();
}
