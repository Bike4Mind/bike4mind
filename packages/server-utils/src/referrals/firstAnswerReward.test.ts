// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockFindById,
  mockCountDocuments,
  mockAddCredits,
  mockGetSettingsMap,
  mockSlack,
  mockBuildAdapters,
  mockPayMilestones,
} = vi.hoisted(() => ({
  mockFindById: vi.fn(),
  mockCountDocuments: vi.fn(),
  mockAddCredits: vi.fn(),
  mockGetSettingsMap: vi.fn(),
  mockSlack: vi.fn(),
  mockBuildAdapters: vi.fn(),
  mockPayMilestones: vi.fn(),
}));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/billing/CreditTransactionModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    CreditTransaction: root.CreditTransaction,
  };
});
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    User: root.User,
  };
});
vi.mock('@bike4mind/services/creditService', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    payCreditReward: root.creditService.payCreditReward,
  };
});
vi.mock('@bike4mind/utils/settings', async importOriginal => {
  const root = await import('@bike4mind/utils');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    getSettingsMap: root.getSettingsMap,
    getSettingsValue: root.getSettingsValue,
  };
});
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  CreditTransaction: { countDocuments: mockCountDocuments },
  User: { findById: mockFindById },
}));
vi.mock('@bike4mind/services', () => ({ creditService: { payCreditReward: mockAddCredits } }));
vi.mock('../credits/creditRewardAdapters', () => ({
  buildCreditRewardAdapters: (...a: unknown[]) => mockBuildAdapters(...a),
}));
vi.mock('@bike4mind/utils', () => ({
  getSettingsMap: mockGetSettingsMap,
  getSettingsValue: (key: string, settings: Record<string, string>, fallback: unknown = 0) =>
    key === 'ReferralMilestones' ? (settings[key] ?? fallback) : Number(settings[key] ?? fallback),
}));
vi.mock('./milestoneReward', async importOriginal => ({
  ...(await importOriginal<typeof import('./milestoneReward')>()),
  payReachedMilestones: mockPayMilestones,
}));
vi.mock('../integrations/slack/slack', () => ({ postMessageToSlack: mockSlack }));
vi.mock('@bike4mind/observability', () => ({ Logger: { error: vi.fn() } }));

import {
  alertForReleasedReferralRewards,
  REFERRAL_REWARD_REASON,
  rewardInviterForFirstAnswer,
} from './firstAnswerReward';

const lean = (value: unknown) => ({ select: () => ({ lean: () => Promise.resolve(value) }) });
const verifiedFriend = {
  emailVerified: true,
  firstValueAt: new Date('2026-10-27T00:00:00Z'),
  referredByUserId: 'inviter1',
};

const givenUsers = (friend: unknown, inviter: unknown = {}) =>
  mockFindById.mockImplementation((id: string) => lean(id === 'friend1' ? friend : inviter));

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSettingsMap.mockResolvedValue({ ReferralFirstAnswerCredits: '1000', ReferralAlertRewardsPerDay: '50' });
  mockAddCredits.mockResolvedValue({ outcome: 'paid', creditTransactionId: 'tx1' });
  mockCountDocuments.mockResolvedValue(1);
  mockBuildAdapters.mockReturnValue({ rewardAdapters: true });
  givenUsers(verifiedFriend);
});

describe('rewardInviterForFirstAnswer', () => {
  it('pays the inviter once with a stable key, a referral reason and the configured amount', async () => {
    await rewardInviterForFirstAnswer('friend1');

    expect(mockAddCredits).toHaveBeenCalledTimes(1);
    expect(mockAddCredits.mock.calls[0][0]).toMatchObject({
      userId: 'inviter1',
      credits: 1000,
      source: 'referral_first_answer',
      reason: REFERRAL_REWARD_REASON,
      transactionId: 'referral-first-answer:inviter1:friend1',
    });
    // No arguments: the default adapters open the payout's own transaction and answer a duplicate quietly.
    expect(mockBuildAdapters).toHaveBeenCalledExactlyOnceWith();
    expect(mockAddCredits.mock.calls[0][1]).toEqual({ rewardAdapters: true });
  });

  it('neither counts nor alerts on a reward queued for the trickle pool', async () => {
    mockAddCredits.mockResolvedValue({ outcome: 'queued' });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockAddCredits).toHaveBeenCalledTimes(1);
    expect(mockCountDocuments).not.toHaveBeenCalled();
    expect(mockSlack).not.toHaveBeenCalled();
  });

  it.each([
    ['has no inviter', { ...verifiedFriend, referredByUserId: null }],
    ['has not verified the email', { ...verifiedFriend, emailVerified: false }],
    ['has no first answer yet', { ...verifiedFriend, firstValueAt: null }],
    ['is synthetic', { ...verifiedFriend, isSynthetic: true }],
    ['is deleted', { ...verifiedFriend, deletedAt: new Date() }],
    ['no longer exists', null],
  ])('pays nothing when the friend %s', async (_label, friend) => {
    givenUsers(friend);
    await rewardInviterForFirstAnswer('friend1');
    expect(mockAddCredits).not.toHaveBeenCalled();
  });

  it('pays nothing while the amount is 0 and no milestone is set', async () => {
    mockGetSettingsMap.mockResolvedValue({ ReferralFirstAnswerCredits: '0' });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(mockPayMilestones).not.toHaveBeenCalled();
  });

  it.each([
    ['is deleted', { deletedAt: new Date() }],
    ['is synthetic', { isSynthetic: true }],
    ['is banned', { isBanned: true }],
    ['has a chargeback pending', { disputePending: true }],
    ['is suspended', { moderation: { status: 'suspended' } }],
    ['is pending suspension', { moderation: { status: 'suspend_pending' } }],
    ['no longer exists', null],
  ])('pays nothing when the inviter %s', async (_label, inviter) => {
    givenUsers(verifiedFriend, inviter);
    await rewardInviterForFirstAnswer('friend1');
    expect(mockAddCredits).not.toHaveBeenCalled();
  });

  it('still pays a throttled inviter', async () => {
    givenUsers(verifiedFriend, { moderation: { status: 'throttled' } });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockAddCredits).toHaveBeenCalledTimes(1);
  });

  it('does not count or alert on a replay that wrote no transaction', async () => {
    mockAddCredits.mockResolvedValue({ outcome: 'duplicate' });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockCountDocuments).not.toHaveBeenCalled();
    expect(mockSlack).not.toHaveBeenCalled();
  });

  it('alerts only on the reward ranked one past the threshold, by counting rewards with a smaller id', async () => {
    mockCountDocuments.mockResolvedValue(50);
    await rewardInviterForFirstAnswer('friend1');
    expect(mockSlack).toHaveBeenCalledTimes(1);
    expect(mockSlack.mock.calls[0][0]).toContain('51');
    expect(mockCountDocuments).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerType: 'User',
        type: 'generic_add',
        reason: REFERRAL_REWARD_REASON,
        createdAt: { $gte: expect.any(Date) },
        _id: { $lt: 'tx1' },
      })
    );

    mockSlack.mockClear();
    mockCountDocuments.mockResolvedValue(49);
    await rewardInviterForFirstAnswer('friend1');
    mockCountDocuments.mockResolvedValue(51);
    await rewardInviterForFirstAnswer('friend1');
    expect(mockSlack).not.toHaveBeenCalled();
  });

  it('falls back to the schema default threshold when the setting is not stored', async () => {
    mockGetSettingsMap.mockResolvedValue({ ReferralFirstAnswerCredits: '1000' });
    mockCountDocuments.mockResolvedValue(50);
    await rewardInviterForFirstAnswer('friend1');
    expect(mockSlack).toHaveBeenCalledTimes(1);
  });

  it('checks milestones for the inviter after the per-friend reward', async () => {
    mockGetSettingsMap.mockResolvedValue({ ReferralFirstAnswerCredits: '1000', ReferralMilestones: '5:500, 10:1500' });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockAddCredits).toHaveBeenCalledTimes(1);
    expect(mockPayMilestones).toHaveBeenCalledExactlyOnceWith(
      'inviter1',
      [
        { friends: 5, credits: 500 },
        { friends: 10, credits: 1500 },
      ],
      expect.any(Function)
    );
    expect(mockAddCredits.mock.invocationCallOrder[0]).toBeLessThan(mockPayMilestones.mock.invocationCallOrder[0]);
  });

  it('checks milestones while the per-friend amount is 0', async () => {
    mockGetSettingsMap.mockResolvedValue({ ReferralFirstAnswerCredits: '0', ReferralMilestones: '5:500' });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(mockPayMilestones).toHaveBeenCalledExactlyOnceWith(
      'inviter1',
      [{ friends: 5, credits: 500 }],
      expect.any(Function)
    );
  });

  it('runs the spike alert on a milestone payout', async () => {
    mockGetSettingsMap.mockResolvedValue({ ReferralMilestones: '5:500', ReferralAlertRewardsPerDay: '50' });
    mockCountDocuments.mockResolvedValue(50);
    mockPayMilestones.mockImplementation(
      async (_inviter: string, _tiers: unknown, onPaid: (id: string) => Promise<void>) => onPaid('milestone-tx')
    );
    await rewardInviterForFirstAnswer('friend1');
    expect(mockCountDocuments).toHaveBeenCalledWith(expect.objectContaining({ _id: { $lt: 'milestone-tx' } }));
    expect(mockSlack).toHaveBeenCalledTimes(1);
  });

  it('pays no milestone to a blocked inviter', async () => {
    mockGetSettingsMap.mockResolvedValue({ ReferralMilestones: '5:500' });
    givenUsers(verifiedFriend, { isBanned: true });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockPayMilestones).not.toHaveBeenCalled();
  });

  it('pays no milestone for a friend who is not active yet', async () => {
    mockGetSettingsMap.mockResolvedValue({ ReferralMilestones: '5:500' });
    givenUsers({ ...verifiedFriend, firstValueAt: null });
    await rewardInviterForFirstAnswer('friend1');
    expect(mockPayMilestones).not.toHaveBeenCalled();
  });

  it('never throws when a dependency fails', async () => {
    mockAddCredits.mockRejectedValue(new Error('db down'));
    await expect(rewardInviterForFirstAnswer('friend1')).resolves.toBeUndefined();
  });
});

describe('alertForReleasedReferralRewards', () => {
  it('runs the spike alert for each reward the held release paid', async () => {
    mockCountDocuments.mockImplementation(async (filter: { _id: { $lt: string } }) =>
      filter._id.$lt === 'released2' ? 50 : 10
    );
    await alertForReleasedReferralRewards(['released1', 'released2']);
    expect(mockCountDocuments).toHaveBeenCalledTimes(2);
    expect(mockSlack).toHaveBeenCalledTimes(1);
    expect(mockSlack.mock.calls[0][0]).toContain('51');
  });

  it('reads nothing when the release paid no referral reward', async () => {
    await alertForReleasedReferralRewards([]);
    expect(mockGetSettingsMap).not.toHaveBeenCalled();
    expect(mockSlack).not.toHaveBeenCalled();
  });
});
