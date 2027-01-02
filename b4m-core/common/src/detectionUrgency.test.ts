import { describe, expect, it } from 'vitest';
import {
  detectionUrgency,
  FAST_KEY_LINK_SIGNAL_KEY,
  paidStandingOf,
  type AccountPaidByUserId,
} from './detectionUrgency';

const paidMap = (
  ...entries: [userId: string, hasPaid: boolean, paymentFlagged: boolean | null][]
): AccountPaidByUserId =>
  new Map(entries.map(([userId, hasPaid, paymentFlagged]) => [userId, { userId, hasPaid, paymentFlagged }]));

const fastKey = (linkKinds: number | null = 0, over: Partial<Parameters<typeof detectionUrgency>[0]> = {}) => ({
  detector: 'fastKeyFarming' as const,
  verdict: null,
  userIds: ['u1'],
  signals: [{ key: FAST_KEY_LINK_SIGNAL_KEY, observed: linkKinds }],
  ...over,
});

const PAID = paidMap(['u1', true, false]);
const rank = (detection: ReturnType<typeof fastKey>, paid: AccountPaidByUserId) =>
  detectionUrgency(detection, { conclusion: 'needs_review', spending: true, paid });
const UNLOWERED = 2;
const LOWERED = detectionUrgency(fastKey(), { conclusion: 'likely_legitimate', spending: false, paid: new Map() });

describe('detectionUrgency', () => {
  it('ranks a paid fast-key detection that needs review with likely legitimate, spending or not', () => {
    expect(rank(fastKey(), PAID)).toBe(LOWERED);
    expect(detectionUrgency(fastKey(), { conclusion: 'needs_review', spending: false, paid: PAID })).toBe(LOWERED);
  });

  it.each(['likely_abuse', undefined] as const)('does not lower a paid one whose conclusion is %s', conclusion => {
    const facts = { conclusion, spending: false };
    expect(detectionUrgency(fastKey(), { ...facts, paid: PAID })).toBe(
      detectionUrgency(fastKey(), { ...facts, paid: new Map() })
    );
  });

  it.each([
    ['unpaid', fastKey(), paidMap(['u1', false, null])],
    ['whose payment could not be read', fastKey(), new Map()],
    ['paid with a link to other accounts', fastKey(1), PAID],
    ['paid with the link count unread', fastKey(null), PAID],
    ['paid but recorded without a link signal', fastKey(0, { signals: [] }), PAID],
    ['paid but flagged', fastKey(), paidMap(['u1', true, true])],
    ['paid, with the flags unread', fastKey(), paidMap(['u1', true, null])],
    ['from another detector', fastKey(0, { detector: 'signupNetworkBurst' }), PAID],
    ['where one account has not paid', fastKey(0, { userIds: ['u1', 'u2'] }), PAID],
    ['naming no account', fastKey(0, { userIds: [] }), PAID],
  ])('does not lower a detection %s', (_name, detection, paid) => {
    expect(rank(detection, paid)).toBe(UNLOWERED);
  });

  it('keeps a reviewed detection last', () => {
    expect(rank(fastKey(0, { verdict: 'confirmed_abuse' }), PAID)).toBeGreaterThan(LOWERED);
  });

  it('orders by conclusion, then spending', () => {
    const of = (conclusion: Parameters<typeof detectionUrgency>[1]['conclusion'], spending: boolean) =>
      detectionUrgency(fastKey(), { conclusion, spending, paid: new Map() });
    const ranks = [
      of('likely_abuse', true),
      of('likely_abuse', false),
      of('needs_review', true),
      of('needs_review', false),
      of(undefined, true),
      of('likely_legitimate', true),
    ];
    expect(ranks).toEqual([...new Set(ranks)].sort((left, right) => left - right));
    expect(of(undefined, false)).toBe(of(undefined, true));
    expect(of('likely_legitimate', false)).toBe(of('likely_legitimate', true));
  });
});

describe('paidStandingOf', () => {
  it('needs every account to have paid, and one flagged payment flags them all', () => {
    expect(paidStandingOf(['a', 'b'], paidMap(['a', true, false], ['b', true, false]))).toBe('paid');
    expect(paidStandingOf(['a', 'b'], paidMap(['a', true, false], ['b', true, true]))).toBe('flagged');
    expect(paidStandingOf(['a', 'b'], paidMap(['a', true, true], ['b', false, null]))).toBeNull();
    expect(paidStandingOf(['a', 'b'], paidMap(['a', true, false]))).toBeNull();
    expect(paidStandingOf([], new Map())).toBeNull();
  });
});
