import { describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database', () => ({
  userRepository: {},
  paymentAttemptRepository: { findUsersWithRiskyPayment: vi.fn(async () => new Set(['risky'])) },
  billingEventRepository: { findUsersWithFlaggedPayment: vi.fn(async () => new Set(['disputed'])) },
}));
vi.mock('@bike4mind/server-utils/models/Subscription', () => ({ subscriptionRepository: {} }));

import { findDetectionAccountPaid, liveDetectionAccountPaidDeps } from './detectionAccountPaid';

const PURCHASED_AT = new Date('2026-01-01T00:00:00Z');
const deps = (stamps: [string, Date | null][] = [], subscribers: string[] = [], flagged: string[] = []) => ({
  creditPurchaseStampsByIds: vi.fn().mockResolvedValue(new Map(stamps)),
  billedSubscriberIds: vi.fn().mockResolvedValue(new Set(subscribers)),
  flaggedPayerIds: vi.fn().mockResolvedValue(new Set(flagged)),
});

describe('findDetectionAccountPaid', () => {
  it('counts a credit purchase or a billed subscription, and leaves out accounts with no user record', async () => {
    const reads = deps(
      [
        ['buyer', PURCHASED_AT],
        ['subscriber', null],
        ['free', null],
      ],
      ['subscriber', 'deleted subscriber'],
      ['subscriber']
    );
    await expect(
      findDetectionAccountPaid(
        ['buyer', 'subscriber', 'free', 'missing', 'deleted subscriber', 'buyer'],
        vi.fn(),
        reads
      )
    ).resolves.toEqual([
      { userId: 'buyer', hasPaid: true, paymentFlagged: false },
      { userId: 'subscriber', hasPaid: true, paymentFlagged: true },
      { userId: 'free', hasPaid: false, paymentFlagged: null },
      { userId: 'deleted subscriber', hasPaid: true, paymentFlagged: false },
    ]);
    expect(reads.creditPurchaseStampsByIds).toHaveBeenCalledTimes(1);
    expect(reads.billedSubscriberIds).toHaveBeenCalledTimes(1);
    expect(reads.flaggedPayerIds).toHaveBeenCalledExactlyOnceWith(['buyer', 'subscriber', 'deleted subscriber']);
  });

  it('follows the current purchase stamp: a purchase after the alert counts, a reversed one stops counting', async () => {
    const paidWith = async (stamp: Date | null) =>
      (await findDetectionAccountPaid(['u1'], vi.fn(), deps([['u1', stamp]])))[0].hasPaid;
    expect(await paidWith(null)).toBe(false);
    expect(await paidWith(PURCHASED_AT)).toBe(true);
    expect(await paidWith(null)).toBe(false);
  });

  it('reads nothing when no account is listed, and no flags when none has paid', async () => {
    const reads = deps([['free', null]]);
    await expect(findDetectionAccountPaid([], vi.fn(), reads)).resolves.toEqual([]);
    expect(reads.creditPurchaseStampsByIds).not.toHaveBeenCalled();
    await findDetectionAccountPaid(['free'], vi.fn(), reads);
    expect(reads.flaggedPayerIds).not.toHaveBeenCalled();
  });

  it('fails as a whole when a paid read fails, so nobody is reported as not having paid', async () => {
    const reads = deps([['free', null]]);
    reads.billedSubscriberIds.mockRejectedValue(new Error('timeout'));
    await expect(findDetectionAccountPaid(['free'], vi.fn(), reads)).rejects.toThrow('timeout');
  });

  it('keeps who paid but leaves the flag unknown, and reports it, when the flag read fails', async () => {
    const reads = deps([['buyer', PURCHASED_AT]]);
    const error = new Error('timeout');
    reads.flaggedPayerIds.mockRejectedValue(error);
    const onFlagReadError = vi.fn();
    await expect(findDetectionAccountPaid(['buyer'], onFlagReadError, reads)).resolves.toEqual([
      { userId: 'buyer', hasPaid: true, paymentFlagged: null },
    ]);
    expect(onFlagReadError).toHaveBeenCalledExactlyOnceWith(error);
  });

  it('flags an account with a risky payment, or one Stripe followed up', async () => {
    await expect(liveDetectionAccountPaidDeps.flaggedPayerIds(['risky', 'disputed', 'clean'])).resolves.toEqual(
      new Set(['risky', 'disputed'])
    );
  });
});
