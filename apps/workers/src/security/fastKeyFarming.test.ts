import { describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database', () => ({}));
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({ getActiveSubscriptionsForUser: vi.fn() }));
vi.mock('@workers/cron/usagePatternSignals', () => ({ PERSONAL_KEY_FILTER: {} }));

import { userService } from '@bike4mind/services';
import { FAST_KEY_FARMING_MAX_AGE_MS, sweepFastKeyFarming, type FastKeyFarmingDeps } from './fastKeyFarming';

const NOW = new Date('2026-12-08T12:00:00Z');
const SIGNED_UP = new Date('2026-12-08T10:00:00Z');
const after = (minutes: number) => new Date(SIGNED_UP.getTime() + minutes * 60_000);

const facts = (overrides: Partial<userService.FastKeyFarmingFacts> = {}): userService.FastKeyFarmingFacts => ({
  signedUpAt: SIGNED_UP,
  selfServeFree: true,
  mfaEnrolledAt: after(2),
  firstApiKeyAt: after(3),
  nonApiUsageEvents: 0,
  ...overrides,
});

const deps = (
  byUser: Record<string, userService.FastKeyFarmingFacts | null | Error>
): FastKeyFarmingDeps & {
  recordOnce: ReturnType<typeof vi.fn>;
} => ({
  loadCandidates: vi.fn(async () => Object.keys(byUser)),
  loadFacts: vi.fn(async (userId: string) => {
    const value = byUser[userId];
    if (value instanceof Error) throw value;
    return value;
  }),
  recordOnce: vi.fn(async () => true),
});

describe('sweepFastKeyFarming', () => {
  it('records a shadow detection that proposes no action, only for accounts that match', async () => {
    const live = deps({ farm: facts(), dev: facts({ nonApiUsageEvents: 4 }), gone: null });
    const onError = vi.fn();

    const result = await sweepFastKeyFarming({ now: NOW, deps: live, onError });

    expect(result).toEqual({ status: 'success', checked: 2, recorded: 1, failed: 0 });
    expect(live.loadCandidates).toHaveBeenCalledWith(new Date(NOW.getTime() - FAST_KEY_FARMING_MAX_AGE_MS));
    expect(live.recordOnce).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detector: 'fastKeyFarming',
        wouldAction: 'none',
        userIds: ['farm'],
        signals: expect.arrayContaining([
          expect.objectContaining({ key: 'minutesToMfa', observed: 2 }),
          expect.objectContaining({ key: 'minutesToFirstKey', observed: 3 }),
          expect.objectContaining({ key: 'nonApiUsageEvents', observed: 0, threshold: 0 }),
        ]),
      }),
      'farm'
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not count an account already recorded', async () => {
    const live = deps({ farm: facts() });
    live.recordOnce.mockResolvedValue(false);

    expect(await sweepFastKeyFarming({ now: NOW, deps: live, onError: vi.fn() })).toMatchObject({ recorded: 0 });
  });

  it('keeps going past an account whose read fails, and reports it', async () => {
    const live = deps({ broken: new Error('read down'), farm: facts() });
    const onError = vi.fn();

    const result = await sweepFastKeyFarming({ now: NOW, deps: live, onError });

    expect(result).toMatchObject({ recorded: 1, failed: 1 });
    expect(onError).toHaveBeenCalledWith('broken', expect.any(Error));
  });

  it('stops before the next account when asked to', async () => {
    const live = deps({ a: facts(), b: facts() });

    const result = await sweepFastKeyFarming({ now: NOW, deps: live, shouldStop: () => true, onError: vi.fn() });

    expect(result).toMatchObject({ status: 'stopped', checked: 0 });
    expect(live.loadFacts).not.toHaveBeenCalled();
  });
});
