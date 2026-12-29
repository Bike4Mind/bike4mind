import { describe, expect, it } from 'vitest';
import type { ShadowDetectionRow } from '@client/app/hooks/data/shadowDetections';
import { accountHeaderSpending, accountSpending, caseSpending, rowSpending } from './SpendingNowChip';

const row = (id: string, userIds: string[], verdict: ShadowDetectionRow['verdict'] = null) =>
  ({ id, userIds, verdict }) as ShadowDetectionRow;
const spent = (detectionId: string, userId: string, credits: number, organizationCredits = 0) => ({
  detectionId,
  userId,
  credits,
  organizationCredits,
});
const accounts = (...userIds: string[]) =>
  userIds.map(userId => ({ userId, detectionCount: 1, linkedAccountCount: 1 }));
const NONE: ReadonlySet<string> = new Set();
const HIDDEN = ' The total may be higher: some detections may be hidden by the filters or the list limit.';

describe('rowSpending', () => {
  it.each([
    [1623.4, 0, 'This account used 1,623 credits after this detection.'],
    [1, 0, 'This account used 1 credit after this detection.'],
    [0.25, 0, 'This account used <1 credit after this detection.'],
    [1623, 800, 'This account used 1,623 credits after this detection. An organization paid 800 credits of that.'],
    [1623, 1623, 'This account used 1,623 credits after this detection. An organization paid for all of it.'],
  ])('explains %s credits with %s paid by an organization', (credits, organizationCredits, explanation) => {
    expect(rowSpending({ credits, organizationCredits })).toEqual({ status: 'spending', explanation });
  });

  it('is unknown when the spend could not be read', () => {
    expect(rowSpending(null)).toEqual({ status: 'unknown' });
  });

  it('is absent without a charge', () => {
    expect(rowSpending(undefined)).toBeUndefined();
    expect(rowSpending({ credits: 0, organizationCredits: 0 })).toBeUndefined();
  });
});

describe('header spending', () => {
  const rows = [row('d1', ['u1']), row('d2', ['u1', 'u2']), row('d3', ['u3'], 'confirmed_abuse')];
  const spendingNow = [
    spent('d2', 'u1', 40, 10),
    spent('d1', 'u1', 100, 30),
    spent('d2', 'u2', 5),
    spent('d3', 'u3', 999),
  ];
  const spending = accountSpending(rows, spendingNow, NONE);

  it('counts each account once from its earliest detection and leaves out reviewed detections', () => {
    expect(caseSpending(accounts('u1', 'u2', 'u3'), spending, NONE, false)).toEqual({
      status: 'spending',
      explanation:
        '2 of 3 linked accounts used 105 credits after their first unreviewed detection. An organization paid 30 credits of that.',
    });
  });

  it('ignores spenders that are not among the linked accounts', () => {
    expect(caseSpending(accounts('u3'), spending, NONE, false)).toBeUndefined();
  });

  it('says a case total may be too low when detections may be hidden', () => {
    expect(caseSpending(accounts('u2', 'u3'), spending, NONE, true)).toEqual({
      status: 'spending',
      explanation: `At least 1 of 2 linked accounts used 5 credits after its first unreviewed detection.${HIDDEN}`,
    });
  });

  it('explains one account, and that its total may be too low', () => {
    const explanation =
      'This account used 100 credits after its first unreviewed detection. An organization paid 30 credits of that.';
    expect(accountHeaderSpending('u1', spending, false)).toEqual({ status: 'spending', explanation });
    expect(accountHeaderSpending('u1', spending, true)).toEqual({
      status: 'spending',
      explanation: `${explanation}${HIDDEN}`,
    });
  });

  it('is absent when nobody is spending', () => {
    expect(caseSpending(accounts('u3'), spending, NONE, true)).toBeUndefined();
    expect(accountHeaderSpending('u3', spending, true)).toBeUndefined();
  });

  it('is unknown after a failed read, but only for accounts with an unreviewed detection', () => {
    const unread = accountSpending(rows, null, NONE);
    expect(caseSpending(accounts('u1', 'u3'), unread, NONE, false)).toEqual({ status: 'unknown' });
    expect(accountHeaderSpending('u2', unread, false)).toEqual({ status: 'unknown' });
    expect(caseSpending(accounts('u3'), unread, NONE, false)).toBeUndefined();
    expect(accountHeaderSpending('u3', unread, false)).toBeUndefined();
  });

  it('leaves suspended accounts out of the count, the credits and the total, and says so', () => {
    const suspended = new Set(['u1']);
    const unsuspended = accountSpending(rows, spendingNow, suspended);
    expect(accountHeaderSpending('u1', unsuspended, false)).toBeUndefined();
    expect(caseSpending(accounts('u1', 'u2', 'u3'), unsuspended, suspended, false)).toEqual({
      status: 'spending',
      explanation:
        '1 of 2 linked accounts used 5 credits after its first unreviewed detection. 1 suspended account is not counted.',
    });
    expect(caseSpending(accounts('u1', 'u2', 'u3'), unsuspended, suspended, true)).toMatchObject({
      explanation: expect.stringContaining(`1 suspended account is not counted.${HIDDEN}`),
    });
  });

  it('says how many suspended accounts are not counted when there are several', () => {
    const suspended = new Set(['u1', 'u3']);
    const unsuspended = accountSpending(rows, spendingNow, suspended);
    expect(caseSpending(accounts('u1', 'u2', 'u3'), unsuspended, suspended, false)).toEqual({
      status: 'spending',
      explanation:
        '1 of 1 linked account used 5 credits after its first unreviewed detection. 2 suspended accounts are not counted.',
    });
  });

  it('is absent when only suspended accounts were spending, or all are suspended', () => {
    const suspended = new Set(['u1', 'u2']);
    const unsuspended = accountSpending(rows, spendingNow, suspended);
    expect(caseSpending(accounts('u1', 'u2', 'u3'), unsuspended, suspended, false)).toBeUndefined();
    expect(caseSpending(accounts('u1', 'u2'), unsuspended, suspended, true)).toBeUndefined();
  });

  it('is unknown after a failed read only while an unsuspended account is unreviewed', () => {
    const one = new Set(['u1']);
    const both = new Set(['u1', 'u2']);
    expect(caseSpending(accounts('u1', 'u2'), accountSpending(rows, null, one), one, false)).toEqual({
      status: 'unknown',
    });
    expect(accountHeaderSpending('u1', accountSpending(rows, null, one), false)).toBeUndefined();
    expect(caseSpending(accounts('u1', 'u2'), accountSpending(rows, null, both), both, false)).toBeUndefined();
  });
});
