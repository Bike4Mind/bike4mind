import { describe, expect, it } from 'vitest';
import { SHADOW_DETECTION_BULK_VERDICT_LIMIT } from '@bike4mind/common';
import { ADMIN_USERS_BULK_MAX } from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import type { ShadowDetectionRow } from '@client/app/hooks/data/shadowDetections';
import { bulkSuspendNotice, bulkSuspendPlan } from './DetectionBulkSuspend';

const objectId = (n: number) => n.toString(16).padStart(24, '0');

const row = (n: number, over: Partial<ShadowDetectionRow> = {}): ShadowDetectionRow => ({
  id: objectId(n),
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: 'summary',
  userIds: [objectId(100_000 + n)],
  network: null,
  signals: [],
  windowMinutes: 180,
  group: null,
  payment: null,
  detectedAt: '2026-12-14T10:00:00.000Z',
  verdict: null,
  verdicts: [],
  revision: 1,
  ...over,
});

describe('bulkSuspendPlan', () => {
  it('grades only the detections not already confirmed abuse', () => {
    const plan = bulkSuspendPlan([row(1), row(2, { verdict: 'confirmed_abuse' })]);

    expect(plan.userIds).toHaveLength(2);
    expect(plan.detectionGrade.items).toEqual([{ id: objectId(1), expectedRevision: 1 }]);
    expect(plan.blockedReason).toBeNull();
  });

  it('names no account for detections without one', () => {
    expect(bulkSuspendPlan([row(1, { userIds: [] })]).userIds).toEqual([]);
  });

  it('refuses more accounts than one batch takes', () => {
    const rows = [row(1, { userIds: Array.from({ length: ADMIN_USERS_BULK_MAX + 1 }, (_, i) => objectId(i + 1)) })];

    expect(bulkSuspendPlan(rows).blockedReason).toBe(`Select up to ${ADMIN_USERS_BULK_MAX.toLocaleString()} accounts`);
  });

  it('refuses more detections than one batch grades', () => {
    const rows = Array.from({ length: SHADOW_DETECTION_BULK_VERDICT_LIMIT + 1 }, (_, i) => row(i + 1));

    expect(bulkSuspendPlan(rows).blockedReason).toBe(
      `Select up to ${SHADOW_DETECTION_BULK_VERDICT_LIMIT.toLocaleString()} detections`
    );
  });
});

describe('bulkSuspendNotice', () => {
  const plan = bulkSuspendPlan([row(1), row(2)]);

  it('adds nothing when every detection was graded or the batch awaits approval', () => {
    expect(bulkSuspendNotice(plan, { reason: 'r', pending: false, detectionGrade: { graded: 2, notGraded: 0 } })).toBe(
      null
    );
    expect(bulkSuspendNotice(plan, { reason: 'r', pending: true })).toBeNull();
  });

  it('counts every detection as ungraded when the grade step failed', () => {
    expect(
      bulkSuspendNotice(plan, {
        reason: 'r',
        pending: false,
        detectionGrade: { graded: 0, notGraded: 0, failed: true },
      })
    ).toMatch(/2 detections were not graded/);
  });

  it('says nothing was graded when no account changed', () => {
    expect(bulkSuspendNotice(plan, { reason: 'r', pending: false })).toBe(
      'No account was changed, so no detection was graded.'
    );
  });
});
