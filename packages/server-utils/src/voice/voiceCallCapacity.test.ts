import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

const { getUserEntitlements, emitMetric } = vi.hoisted(() => ({
  getUserEntitlements: vi.fn(),
  emitMetric: vi.fn(),
}));
vi.mock('../entitlements/index', () => ({
  getUserEntitlements,
  toEntitlementUser: (user: unknown) => user,
}));
vi.mock('../utils/cloudwatch', () => ({ emitMetric }));

import {
  VOICE_CALL_SLOT_SECONDS,
  admitVoiceCall,
  claimVoiceCallSlot,
  isFreeVoiceCaller,
  isVoiceProviderBusy,
  logVoiceProviderFailure,
  releaseVoiceCallSlot,
  type VoiceCallSlotStore,
} from './voiceCallCapacity';

// The lease semantics of CacheRepository.tryAcquireLease (lapsed leases pruned, admit while fewer
// than `limit` remain), on a clock the test moves. The real store's atomicity is covered by
// voiceCallCapacity.e2e.test.ts.
function createLeaseStore() {
  let now = 0;
  const keys = new Map<string, Map<string, number>>();
  const live = (key: string) => {
    const holders = keys.get(key) ?? new Map<string, number>();
    for (const [id, expiresAt] of holders) if (expiresAt <= now) holders.delete(id);
    keys.set(key, holders);
    return holders;
  };
  const store: VoiceCallSlotStore = {
    tryAcquireLease: vi.fn(async (key: string, holderId: string, limit: number, leaseMs: number) => {
      const holders = live(key);
      if (holders.size >= limit) return false;
      holders.set(holderId, now + leaseMs);
      return true;
    }),
    releaseLease: vi.fn(async (key: string, holderId: string) => {
      live(key).delete(holderId);
    }),
  };
  return {
    store,
    advance: (ms: number) => {
      now += ms;
    },
    held: (key: string) => live(key).size,
  };
}

const ALL = 'provider-slots:elevenlabs:voice-call';
const FREE = 'provider-slots:elevenlabs:voice-call:free';
const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as Logger;
const user = (id: string, extra: Partial<IUserDocument> = {}) => ({ id, ...extra }) as IUserDocument;

beforeEach(() => {
  vi.clearAllMocks();
  getUserEntitlements.mockResolvedValue([]);
});

describe('claimVoiceCallSlot', () => {
  const limits = { maxConcurrentCalls: 3, freeMaxConcurrentCalls: 3 };

  it('admits calls up to the cap and refuses the next', async () => {
    const { store } = createLeaseStore();
    for (const id of ['a', 'b', 'c']) {
      expect(await claimVoiceCallSlot(store, id, limits, false)).toEqual({ admitted: true });
    }
    expect(await claimVoiceCallSlot(store, 'd', limits, false)).toEqual({ admitted: false, pool: 'all', limit: 3 });
  });

  it('gives a slot back when the call releases it', async () => {
    const { store } = createLeaseStore();
    for (const id of ['a', 'b', 'c']) await claimVoiceCallSlot(store, id, limits, false);
    await releaseVoiceCallSlot(store, 'b', logger);
    expect(await claimVoiceCallSlot(store, 'd', limits, false)).toEqual({ admitted: true });
  });

  it('frees the slot of a call that never ended once the longest call could have run', async () => {
    const { store, advance } = createLeaseStore();
    for (const id of ['a', 'b', 'c']) await claimVoiceCallSlot(store, id, limits, false);
    advance(VOICE_CALL_SLOT_SECONDS * 1000 - 1);
    expect((await claimVoiceCallSlot(store, 'd', limits, false)).admitted).toBe(false);
    advance(1);
    expect(await claimVoiceCallSlot(store, 'd', limits, false)).toEqual({ admitted: true });
  });

  it('a stale slot outlasts the longest call: connect grace plus the five-minute cap', () => {
    expect(VOICE_CALL_SLOT_SECONDS).toBe(120 + 300 + 60);
  });

  it('admits everyone while the cap is 0', async () => {
    const { store } = createLeaseStore();
    const unlimited = { maxConcurrentCalls: 0, freeMaxConcurrentCalls: 0 };
    for (let i = 0; i < 50; i++) {
      expect((await claimVoiceCallSlot(store, `u${i}`, unlimited, true)).admitted).toBe(true);
    }
    expect(store.tryAcquireLease).not.toHaveBeenCalled();
  });

  describe('paid reserve', () => {
    const reserved = { maxConcurrentCalls: 4, freeMaxConcurrentCalls: 2 };

    it('caps free accounts at the cap minus the reserve, and leaves the reserve to paid accounts', async () => {
      const { store, held } = createLeaseStore();
      expect((await claimVoiceCallSlot(store, 'f1', reserved, true)).admitted).toBe(true);
      expect((await claimVoiceCallSlot(store, 'f2', reserved, true)).admitted).toBe(true);
      expect(await claimVoiceCallSlot(store, 'f3', reserved, true)).toEqual({
        admitted: false,
        pool: 'free',
        limit: 2,
      });
      expect((await claimVoiceCallSlot(store, 'p1', reserved, false)).admitted).toBe(true);
      expect((await claimVoiceCallSlot(store, 'p2', reserved, false)).admitted).toBe(true);
      expect((await claimVoiceCallSlot(store, 'p3', reserved, false)).admitted).toBe(false);
      expect(held(FREE)).toBe(2);
      expect(held(ALL)).toBe(4);
    });

    it('returns the free slot when paid calls already fill the cap', async () => {
      const { store, held } = createLeaseStore();
      for (const id of ['p1', 'p2', 'p3', 'p4']) await claimVoiceCallSlot(store, id, reserved, false);
      expect(await claimVoiceCallSlot(store, 'f1', reserved, true)).toEqual({ admitted: false, pool: 'all', limit: 4 });
      expect(held(FREE)).toBe(0);
    });

    it('refuses every free call when the reserve covers the whole cap', async () => {
      const { store } = createLeaseStore();
      const allReserved = { maxConcurrentCalls: 2, freeMaxConcurrentCalls: 0 };
      expect(await claimVoiceCallSlot(store, 'f1', allReserved, true)).toEqual({
        admitted: false,
        pool: 'free',
        limit: 0,
      });
      expect((await claimVoiceCallSlot(store, 'p1', allReserved, false)).admitted).toBe(true);
    });

    it('releasing a free call frees both of its slots', async () => {
      const { store, held } = createLeaseStore();
      await claimVoiceCallSlot(store, 'f1', reserved, true);
      await releaseVoiceCallSlot(store, 'f1', logger);
      expect(held(FREE)).toBe(0);
      expect(held(ALL)).toBe(0);
    });
  });
});

describe('releaseVoiceCallSlot', () => {
  it('logs and swallows a failed release: the lease lapses on its own', async () => {
    const store: VoiceCallSlotStore = {
      tryAcquireLease: vi.fn(),
      releaseLease: vi.fn().mockRejectedValue(new Error('db down')),
    };
    await expect(releaseVoiceCallSlot(store, 'x', logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('isFreeVoiceCaller', () => {
  it('never counts an admin or a developer as free', async () => {
    expect(await isFreeVoiceCaller(user('a', { isAdmin: true }), logger)).toBe(false);
    expect(await isFreeVoiceCaller(user('d', { tags: ['Developer'] }), logger)).toBe(false);
    expect(getUserEntitlements).not.toHaveBeenCalled();
  });

  it('reads the paid plan from the entitlements', async () => {
    getUserEntitlements.mockResolvedValueOnce(['plan:paid']);
    expect(await isFreeVoiceCaller(user('p'), logger)).toBe(false);
    getUserEntitlements.mockResolvedValueOnce([]);
    expect(await isFreeVoiceCaller(user('f'), logger)).toBe(true);
  });

  it('counts the caller as free when the entitlement read fails', async () => {
    getUserEntitlements.mockRejectedValueOnce(new Error('stripe down'));
    expect(await isFreeVoiceCaller(user('x'), logger)).toBe(true);
  });

  it("counts the caller as paid when the entitlement read fails and onReadFailure is 'paid'", async () => {
    getUserEntitlements.mockRejectedValueOnce(new Error('stripe down'));
    expect(await isFreeVoiceCaller(user('x'), logger, { onReadFailure: 'paid' })).toBe(false);
  });
});

describe('admitVoiceCall', () => {
  it('takes a slot under its own lease id and returns its release', async () => {
    const { store, held } = createLeaseStore();
    const { slotId, release } = await admitVoiceCall({
      user: user('u1'),
      limits: { maxConcurrentCalls: 2, freeMaxConcurrentCalls: 2 },
      store,
      logger,
      route: 'realtime',
    });
    expect(slotId).toEqual(expect.any(String));
    expect(store.tryAcquireLease).toHaveBeenCalledWith(ALL, slotId, 2, expect.any(Number));
    await release();
    expect(held(ALL)).toBe(0);
  });

  it('gives every call its own lease, so ending one leaves the other holding its slot', async () => {
    const { store, held } = createLeaseStore();
    const args = { limits: { maxConcurrentCalls: 3, freeMaxConcurrentCalls: 3 }, store, logger, route: 'v2' as const };
    // The same account starting two calls at once: nothing in the lease id may depend on the clock.
    const first = await admitVoiceCall({ ...args, user: user('u1') });
    const second = await admitVoiceCall({ ...args, user: user('u1') });
    expect(first.slotId).not.toBe(second.slotId);
    expect(held(ALL)).toBe(2);

    await releaseVoiceCallSlot(store, first.slotId!, logger);
    expect(held(ALL)).toBe(1);
    await releaseVoiceCallSlot(store, first.slotId!, logger);
    expect(held(ALL)).toBe(1);
    await second.release();
    expect(held(ALL)).toBe(0);
  });

  it('takes no slot and stores no id when no cap applies', async () => {
    const { store } = createLeaseStore();
    const admission = await admitVoiceCall({
      user: user('u1'),
      limits: { maxConcurrentCalls: 0, freeMaxConcurrentCalls: 0 },
      store,
      logger,
      route: 'v2',
    });
    expect(admission.slotId).toBeNull();
    expect(store.tryAcquireLease).not.toHaveBeenCalled();
  });

  it('skips the plan lookup while nothing is reserved for paid accounts', async () => {
    const { store } = createLeaseStore();
    await admitVoiceCall({
      user: user('u1'),
      limits: { maxConcurrentCalls: 2, freeMaxConcurrentCalls: 2 },
      store,
      logger,
      route: 'v2',
    });
    expect(getUserEntitlements).not.toHaveBeenCalled();
  });

  it('refuses a full platform with a 503 voice_capacity_reached, a Retry-After, a log line and a metric', async () => {
    const { store } = createLeaseStore();
    const limits = { maxConcurrentCalls: 1, freeMaxConcurrentCalls: 1 };
    await admitVoiceCall({ user: user('u1'), limits, store, logger, route: 'realtime' });

    const refusal = admitVoiceCall({
      user: user('u2'),
      limits,
      store,
      logger,
      route: 'realtime',
    });
    await expect(refusal).rejects.toMatchObject({
      statusCode: 503,
      message: 'Voice is busy right now. Try again in a few minutes.',
      additionalInfo: { errorCode: 'voice_capacity_reached', retryAfter: 60 },
      expected: true,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      '[voice-capacity] call refused: voice call slots are full',
      expect.objectContaining({ route: 'realtime', pool: 'all', limit: 1, userId: 'u2' })
    );
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Voice', 'CallRefusedAtCapacity', 1, { Pool: 'all' }, 'Count');
  });

  it('refuses a free caller at the free share while a paid caller still starts', async () => {
    const { store } = createLeaseStore();
    const limits = { maxConcurrentCalls: 2, freeMaxConcurrentCalls: 1 };
    const args = { limits, store, logger, route: 'v2' as const };
    await admitVoiceCall({ ...args, user: user('free1') });

    await expect(admitVoiceCall({ ...args, user: user('free2') })).rejects.toMatchObject({
      additionalInfo: { errorCode: 'voice_capacity_reached' },
    });
    expect(emitMetric).toHaveBeenCalledWith('Lumina5/Voice', 'CallRefusedAtCapacity', 1, { Pool: 'free' }, 'Count');

    getUserEntitlements.mockResolvedValueOnce(['plan:paid']);
    await expect(admitVoiceCall({ ...args, user: user('paid1') })).resolves.toMatchObject({
      slotId: expect.any(String),
    });
  });
});

describe('logVoiceProviderFailure', () => {
  const statusError = (status: number) => Object.assign(new Error(`failed: ${status}`), { status });

  it('treats a provider at capacity (429, 503) as busy and anything else as a fault', () => {
    expect(isVoiceProviderBusy(statusError(429))).toBe(true);
    expect(isVoiceProviderBusy(statusError(503))).toBe(true);
    expect(isVoiceProviderBusy(statusError(500))).toBe(false);
    expect(isVoiceProviderBusy(new Error('socket hang up'))).toBe(false);
    expect(isVoiceProviderBusy('nope')).toBe(false);
  });

  it('logs a busy provider at warn and a fault at error', () => {
    const log = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;
    logVoiceProviderFailure(log, 'provider failed', statusError(429));
    expect(log.warn).toHaveBeenCalledWith('provider failed', { err: 'failed: 429', providerBusy: true });
    expect(log.error).not.toHaveBeenCalled();

    logVoiceProviderFailure(log, 'provider failed', statusError(500));
    expect(log.error).toHaveBeenCalledWith('provider failed', { err: 'failed: 500' });
  });
});
