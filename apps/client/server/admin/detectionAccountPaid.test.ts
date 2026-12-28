import { describe, expect, it, vi } from 'vitest';
import { findDetectionAccountPaid } from './detectionAccountPaid';

const deps = (stamps: [string, Date | null][] = [], subscribers: string[] = []) => ({
  creditPurchaseStampsByIds: vi.fn().mockResolvedValue(new Map(stamps)),
  billedSubscriberIds: vi.fn().mockResolvedValue(new Set(subscribers)),
});

describe('findDetectionAccountPaid', () => {
  it('counts a credit purchase or a billed subscription, and leaves out accounts with no user record', async () => {
    const reads = deps(
      [
        ['buyer', new Date('2026-01-01T00:00:00Z')],
        ['subscriber', null],
        ['free', null],
      ],
      ['subscriber', 'deleted subscriber']
    );
    await expect(
      findDetectionAccountPaid(['buyer', 'subscriber', 'free', 'missing', 'deleted subscriber', 'buyer'], reads)
    ).resolves.toEqual([
      { userId: 'buyer', hasPaid: true },
      { userId: 'subscriber', hasPaid: true },
      { userId: 'free', hasPaid: false },
      { userId: 'deleted subscriber', hasPaid: true },
    ]);
    expect(reads.creditPurchaseStampsByIds).toHaveBeenCalledTimes(1);
    expect(reads.billedSubscriberIds).toHaveBeenCalledTimes(1);
  });

  it('reads nothing when no account is listed', async () => {
    const reads = deps();
    await expect(findDetectionAccountPaid([], reads)).resolves.toEqual([]);
    expect(reads.creditPurchaseStampsByIds).not.toHaveBeenCalled();
  });

  it('fails as a whole when either read fails, so nobody is reported as not having paid', async () => {
    const reads = deps([['free', null]]);
    reads.billedSubscriberIds.mockRejectedValue(new Error('timeout'));
    await expect(findDetectionAccountPaid(['free'], reads)).rejects.toThrow('timeout');
  });
});
