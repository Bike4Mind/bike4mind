import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findUser: vi.fn(),
  findLinkDetectors: vi.fn(),
  countSameMailboxPeers: vi.fn(),
  usageTimelineByUser: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  User: { findById: () => ({ lean: h.findUser }) },
  shadowDetectionRepository: { findLinkDetectors: h.findLinkDetectors },
  userRepository: { countSameMailboxPeers: h.countSameMailboxPeers },
  usageEventRepository: { usageTimelineByUser: h.usageTimelineByUser },
}));

import { loadFastKeyCorroboration } from './fastKeyCorroboration';

const NOW = new Date('2026-12-08T12:00:00Z');
const createdAt = new Date('2026-12-05T12:00:00Z');

describe('loadFastKeyCorroboration', () => {
  beforeEach(() => {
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
      purchasedCredits: true,
      usage,
    });
    expect(h.findLinkDetectors).toHaveBeenCalledWith({ userId: 'u1', signupIp: '203.0.113.7', signedUpAt: createdAt });
    expect(h.usageTimelineByUser).toHaveBeenCalledWith('u1', createdAt, NOW);
  });

  it('reports a missing grant, IP and purchase as absent, and a missing account as null', async () => {
    h.findUser.mockResolvedValue({ createdAt });
    await expect(loadFastKeyCorroboration('u1', NOW)).resolves.toMatchObject({ grant: null, purchasedCredits: false });
    expect(h.findLinkDetectors).toHaveBeenCalledWith(expect.objectContaining({ signupIp: null }));

    h.findUser.mockResolvedValue(null);
    await expect(loadFastKeyCorroboration('u1', NOW)).resolves.toBeNull();
  });
});
