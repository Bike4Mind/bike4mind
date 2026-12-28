import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  findUser: vi.fn(),
  activePlans: vi.fn(),
  findLinkDetectors: vi.fn(),
  countSameMailboxPeers: vi.fn(),
  usageTimelineByUser: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  User: { findById: h.findById },
  shadowDetectionRepository: { findLinkDetectors: h.findLinkDetectors },
  userRepository: { countSameMailboxPeers: h.countSameMailboxPeers },
  usageEventRepository: { usageTimelineByUser: h.usageTimelineByUser },
}));

vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({
  getActiveSubscriptionsForUser: h.activePlans,
}));

import type { ShadowDetectionItem } from '@bike4mind/common';
import { loadFastKeyCorroboration } from './fastKeyCorroboration';
import { liveStaleDetectionGradeDeps } from './shadowDetectionAutoGrade';

const NOW = new Date('2026-12-08T12:00:00Z');
const createdAt = new Date('2026-12-05T12:00:00Z');

describe('loadFastKeyCorroboration', () => {
  beforeEach(() => {
    h.findById.mockReset().mockReturnValue({ lean: h.findUser });
    h.activePlans.mockReset().mockResolvedValue([]);
    h.findLinkDetectors.mockReset().mockResolvedValue([]);
    h.countSameMailboxPeers.mockReset().mockResolvedValue(new Map());
    h.usageTimelineByUser.mockReset().mockResolvedValue([]);
  });

  it('reads the links, grant, purchase and usage since signup', async () => {
    const usage = [{ at: createdAt, credits: 5, apiEvents: 1, nonApiEvents: 0 }];
    h.findUser.mockResolvedValue({
      createdAt,
      signupMeta: { ip: '203.0.113.7' },
      signupGrant: { creditsReleased: 500, inviteBonusPaid: 100 },
      lastCreditsPurchasedAt: createdAt,
    });
    h.findLinkDetectors.mockResolvedValue(['signupNetworkBurst']);
    h.countSameMailboxPeers.mockResolvedValue(new Map([['u1', 2]]));
    h.usageTimelineByUser.mockResolvedValue(usage);

    await expect(loadFastKeyCorroboration('u1', NOW)).resolves.toEqual({
      signedUpAt: createdAt,
      linkDetectors: ['signupNetworkBurst'],
      sameMailboxAccounts: 2,
      grant: { creditsReleased: 500, inviteBonusPaid: 100 },
      paying: true,
      usage,
    });
    expect(h.findById).toHaveBeenCalledExactlyOnceWith('u1', {
      createdAt: 1,
      'signupMeta.ip': 1,
      signupGrant: 1,
      lastCreditsPurchasedAt: 1,
    });
    expect(h.countSameMailboxPeers).toHaveBeenCalledExactlyOnceWith(['u1']);
    expect(h.activePlans).toHaveBeenCalledExactlyOnceWith('u1');
    expect(h.findLinkDetectors).toHaveBeenCalledWith({ userId: 'u1', signupIp: '203.0.113.7', signedUpAt: createdAt });
    expect(h.usageTimelineByUser).toHaveBeenCalledWith('u1', createdAt, NOW);
  });

  it('reports a missing grant, IP and purchase as absent, and a missing account as null', async () => {
    h.findUser.mockResolvedValue({ createdAt });
    await expect(loadFastKeyCorroboration('u1', NOW)).resolves.toMatchObject({ grant: null, paying: false });
    expect(h.findLinkDetectors).toHaveBeenCalledWith(expect.objectContaining({ signupIp: null }));

    h.findUser.mockResolvedValue(null);
    await expect(loadFastKeyCorroboration('u1', NOW)).resolves.toBeNull();
  });

  it.each([
    ['link', h.findLinkDetectors],
    ['shared mailbox', h.countSameMailboxPeers],
    ['usage', h.usageTimelineByUser],
    ['plan', h.activePlans],
  ])('rejects when the %s read fails, rather than reporting nothing found', async (_label, read) => {
    h.findUser.mockResolvedValue({ createdAt });
    read.mockRejectedValue(new Error('read failed'));
    await expect(loadFastKeyCorroboration('u1', NOW)).rejects.toThrow('read failed');
  });

  it.each([
    ['a subscriber', [{ priceId: 'price_plan' }], false],
    ['an account without a plan', [], true],
  ])('rechecks spend beyond the signup grants of %s', async (_label, plans, corroborated) => {
    h.findUser.mockResolvedValue({ createdAt, signupGrant: { creditsReleased: 1000 } });
    h.activePlans.mockResolvedValue(plans);
    h.usageTimelineByUser.mockResolvedValue([{ at: createdAt, credits: 1500, apiEvents: 0, nonApiEvents: 3 }]);
    const { recheck } = liveStaleDetectionGradeDeps('fastKeyFarming', {
      writeAudit: vi.fn(),
      logger: { error: vi.fn() },
    });

    // Cast: the recheck reads only the named accounts.
    await expect(recheck!({ userIds: ['u1'] } as ShadowDetectionItem)).resolves.toMatchObject({ corroborated });
  });

  it.each([
    ['most of', 450, true],
    ['part of', 200, false],
  ])('rechecks an account that spent %s its grant through the API in separate hours', async (_label, credits, held) => {
    h.findUser.mockResolvedValue({ createdAt, signupGrant: { creditsReleased: 1000 } });
    h.usageTimelineByUser.mockResolvedValue(
      [1, 4].map(hour => ({
        at: new Date(createdAt.getTime() + hour * 60 * 60_000),
        credits,
        apiEvents: 1,
        nonApiEvents: 0,
      }))
    );
    const { recheck } = liveStaleDetectionGradeDeps('fastKeyFarming', {
      writeAudit: vi.fn(),
      logger: { error: vi.fn() },
    });

    // Cast: the recheck reads only the named accounts.
    await expect(recheck!({ userIds: ['u1'] } as ShadowDetectionItem)).resolves.toMatchObject({ corroborated: held });
  });
});
