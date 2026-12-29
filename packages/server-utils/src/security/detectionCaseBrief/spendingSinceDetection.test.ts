import { describe, expect, it, vi } from 'vitest';
import type { ShadowDetectionItem } from '@bike4mind/common';
import { spendingNowSince, spendingSinceDetection } from './spendingSinceDetection';

const item = (id: string, userIds: string[], detectedAt: string, verdict: ShadowDetectionItem['verdict'] = null) =>
  ({ id, userIds, detectedAt: new Date(detectedAt), verdict }) as ShadowDetectionItem;

describe('spendingSinceDetection', () => {
  it('reads one window per account on each unreviewed detection and keeps the charged ones', async () => {
    const charged = vi.fn(async () => ({
      'd1:u1': { credits: 40, organizationCredits: 15 },
      'd1:u2': { credits: 0, organizationCredits: 0 },
    }));

    const result = await spendingSinceDetection(
      [
        item('d1', ['u1', 'u2', 'u1'], '2026-10-01T00:00:00Z'),
        item('d2', ['u3'], '2026-10-02T00:00:00Z', 'confirmed_abuse'),
      ],
      charged
    );

    expect(charged).toHaveBeenCalledWith([
      { userId: 'u1', since: new Date('2026-10-01T00:00:00Z'), key: 'd1:u1' },
      { userId: 'u2', since: new Date('2026-10-01T00:00:00Z'), key: 'd1:u2' },
    ]);
    expect(result).toEqual([{ detectionId: 'd1', userId: 'u1', credits: 40, organizationCredits: 15 }]);
  });
});

describe('spendingNowSince', () => {
  it('counts each unsuspended account once, from its earliest detection but no earlier than the floor', async () => {
    const charged = vi.fn(async () => ({
      u1: { credits: 30, organizationCredits: 30 },
      u2: { credits: 12.5, organizationCredits: 0 },
      u3: { credits: 0, organizationCredits: 0 },
      u5: { credits: 500, organizationCredits: 0 },
    }));
    const findSuspended = vi.fn(async () => new Set(['u5']));
    const floor = new Date('2026-10-05T00:00:00Z');

    const result = await spendingNowSince(
      [
        item('d1', ['u1'], '2026-10-01T00:00:00Z'),
        item('d2', ['u1', 'u2'], '2026-10-06T00:00:00Z'),
        item('d3', ['u3'], '2026-10-07T00:00:00Z'),
        item('d5', ['u5'], '2026-10-08T00:00:00Z'),
        item('d4', ['u4'], '2026-10-07T00:00:00Z', 'legitimate_human'),
      ],
      floor,
      charged,
      findSuspended
    );

    expect(charged).toHaveBeenCalledWith([
      { key: 'u1', userId: 'u1', since: floor },
      { key: 'u2', userId: 'u2', since: new Date('2026-10-06T00:00:00Z') },
      { key: 'u3', userId: 'u3', since: new Date('2026-10-07T00:00:00Z') },
      { key: 'u5', userId: 'u5', since: new Date('2026-10-08T00:00:00Z') },
    ]);
    expect(findSuspended).toHaveBeenCalledWith(['u1', 'u2', 'u5']);
    expect(result).toEqual({ accounts: 2, credits: 42.5 });
  });
});
