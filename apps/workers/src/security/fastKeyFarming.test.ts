import { describe, expect, it, vi } from 'vitest';

const { findUser } = vi.hoisted(() => ({ findUser: vi.fn() }));
const membershipOrgIds = vi.hoisted(() => vi.fn(async (): Promise<string[]> => []));
vi.mock('@bike4mind/database', () => ({
  User: { findById: () => ({ lean: findUser }) },
  UserAuthAuditLogModel: { findOne: () => ({ sort: () => ({ lean: async () => null }) }) },
  UserApiKey: { findOne: () => ({ sort: () => ({ lean: async () => null }) }) },
  UsageEvent: { countDocuments: async () => 0 },
  organizationRepository: { findMembershipOrgIds: membershipOrgIds },
}));
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({
  getActiveSubscriptionsForUser: vi.fn(async () => []),
}));
vi.mock('./fastKeyCorroboration', () => ({ loadFastKeyCorroboration: vi.fn() }));
vi.mock('@workers/cron/usagePatternSignals', () => ({ PERSONAL_KEY_FILTER: {} }));

import { userService } from '@bike4mind/services';
import { loadFastKeyCorroboration } from './fastKeyCorroboration';
import {
  FAST_KEY_FARMING_MAX_AGE_MS,
  liveFastKeyFarmingDeps,
  sweepFastKeyFarming,
  type FastKeyFarmingDeps,
} from './fastKeyFarming';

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

const corroboration = (
  overrides: Partial<userService.FastKeyCorroborationFacts> = {}
): userService.FastKeyCorroborationFacts => ({
  signedUpAt: SIGNED_UP,
  linkDetectors: ['accountCampaign'],
  sameMailboxAccounts: 0,
  grant: { creditsReleased: 1000, inviteBonusPaid: 0 },
  paying: false,
  usage: [],
  ...overrides,
});

const deps = (
  byUser: Record<string, userService.FastKeyFarmingFacts | null | Error>
): FastKeyFarmingDeps & {
  recordOnce: ReturnType<typeof vi.fn>;
  loadCorroboration: ReturnType<typeof vi.fn>;
} => ({
  loadCandidates: vi.fn(async () => Object.keys(byUser)),
  loadFacts: vi.fn(async (userId: string) => {
    const value = byUser[userId];
    if (value instanceof Error) throw value;
    return value;
  }),
  loadCorroboration: vi.fn(async () => corroboration()),
  recordOnce: vi.fn(async () => true),
});

describe('sweepFastKeyFarming', () => {
  it('records a shadow detection that proposes no action, only for accounts that match', async () => {
    const live = deps({ farm: facts(), dev: facts({ nonApiUsageEvents: 4 }), gone: null });
    const onError = vi.fn();

    const result = await sweepFastKeyFarming({ now: NOW, deps: live, onError });

    expect(result).toEqual({ status: 'success', checked: 2, recorded: 1, uncorroborated: 0, failed: 0 });
    expect(live.loadCandidates).toHaveBeenCalledWith(new Date(NOW.getTime() - FAST_KEY_FARMING_MAX_AGE_MS));
    expect(live.recordOnce).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detector: 'fastKeyFarming',
        policyVersion: 2,
        wouldAction: 'none',
        summary:
          '2FA enrolled 2 and first API key created 3 minutes after signup, with no usage outside the API. ' +
          'Backed by: linked to other accounts (account campaign)',
        userIds: ['farm'],
        signals: expect.arrayContaining([
          expect.objectContaining({ key: 'minutesToMfa', observed: 2 }),
          expect.objectContaining({ key: 'minutesToFirstKey', observed: 3 }),
          expect.objectContaining({ key: 'nonApiUsageEvents', observed: 0, threshold: 0 }),
          expect.objectContaining({ key: 'accountLinkKinds', observed: 1 }),
          expect.objectContaining({ key: 'spendGrantShare', observed: 0 }),
          expect.objectContaining({ key: 'peakBurstGrantShare', observed: 0 }),
          expect.objectContaining({ key: 'activeApiDays', observed: 0 }),
        ]),
      }),
      'farm'
    );
    // Corroboration is read only for the account whose sequence matched.
    expect(live.loadCorroboration).toHaveBeenCalledExactlyOnceWith('farm', NOW);
    expect(onError).not.toHaveBeenCalled();
  });

  it('records the measured value and threshold of each corroborating signal', async () => {
    const live = deps({ farm: facts() });
    const api = (minute: number, credits: number) => ({ at: after(minute), credits, apiEvents: 1, nonApiEvents: 0 });
    live.loadCorroboration.mockResolvedValue(
      corroboration({
        sameMailboxAccounts: 1,
        grant: { creditsReleased: 1000, inviteBonusPaid: 600 },
        usage: [api(5, 700), api(25 * 60, 100)],
      })
    );

    await sweepFastKeyFarming({ now: NOW, deps: live, onError: vi.fn() });

    const [recorded] = live.recordOnce.mock.calls[0] as Parameters<FastKeyFarmingDeps['recordOnce']>;
    expect(recorded.signals.slice(3).map(({ key, observed, threshold }) => [key, observed, threshold])).toEqual([
      ['accountLinkKinds', 2, 1],
      ['spendGrantShare', 0.5, 0.8],
      ['peakBurstGrantShare', 0.7, 0.6],
      ['activeApiDays', 2, 3],
    ]);
  });

  it('skips an account deleted between the two reads, without counting it as failed', async () => {
    const live = deps({ farm: facts() });
    live.loadCorroboration.mockResolvedValue(null);
    const onError = vi.fn();

    expect(await sweepFastKeyFarming({ now: NOW, deps: live, onError })).toMatchObject({
      recorded: 0,
      uncorroborated: 0,
      failed: 0,
    });
    expect(live.recordOnce).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not record a matching account nothing backs, and records it once something does', async () => {
    const live = deps({ farm: facts() });
    live.loadCorroboration.mockResolvedValueOnce(corroboration({ linkDetectors: [] }));

    expect(await sweepFastKeyFarming({ now: NOW, deps: live, onError: vi.fn() })).toMatchObject({
      checked: 1,
      recorded: 0,
      uncorroborated: 1,
    });
    expect(live.recordOnce).not.toHaveBeenCalled();

    expect(await sweepFastKeyFarming({ now: NOW, deps: live, onError: vi.fn() })).toMatchObject({
      recorded: 1,
      uncorroborated: 0,
    });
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

describe('liveFastKeyFarmingDeps', () => {
  it('reads corroboration with the loader the stale-detection grader uses', () => {
    expect(liveFastKeyFarmingDeps().loadCorroboration).toBe(loadFastKeyCorroboration);
  });

  it.each([
    [73, true],
    [96, true],
    [97, false],
  ])('reads an account %s hours old: %s', async (hours, read) => {
    findUser.mockResolvedValue({ createdAt: new Date(NOW.getTime() - hours * 60 * 60_000) });
    expect((await liveFastKeyFarmingDeps().loadFacts('u1', NOW)) !== null).toBe(read);
  });

  it('does not count an organization member who pays personally as self-serve free', async () => {
    findUser.mockResolvedValue({ createdAt: new Date(NOW.getTime() - 80 * 60 * 60_000), organizationId: null });
    await expect(liveFastKeyFarmingDeps().loadFacts('u1', NOW)).resolves.toMatchObject({ selfServeFree: true });
    membershipOrgIds.mockResolvedValueOnce(['org-1']);
    await expect(liveFastKeyFarmingDeps().loadFacts('u1', NOW)).resolves.toMatchObject({ selfServeFree: false });
  });
});
