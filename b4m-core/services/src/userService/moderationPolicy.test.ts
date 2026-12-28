import { describe, it, expect, beforeEach, vi, Mock } from 'vitest';
import {
  MODERATION_NON_STRIKE_CATEGORIES,
  MODERATION_POLICY,
  countHitsWithinWindow,
  evaluateModerationPolicy,
  moderationThrottleKey,
  applyModerationHit,
  moderationEscalationAlert,
  isModerationBlock,
  isModerationStrike,
  isWelfareHit,
  moderationStrikeWarning,
} from './moderationPolicy';
import {
  MODERATION_WELFARE_CATEGORIES,
  MODERATION_WELFARE_REVIEW_WINDOW_MS,
  type IModerationHit,
  type UserModerationStatus,
} from '@bike4mind/common';

const NOW = new Date('2026-07-03T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 60 * 60 * 1000);

describe('moderationPolicy - countHitsWithinWindow', () => {
  it('returns 0 for undefined/empty hits', () => {
    expect(countHitsWithinWindow(undefined, NOW)).toBe(0);
    expect(countHitsWithinWindow([], NOW)).toBe(0);
  });

  it('counts only hits within the rolling window', () => {
    const hits = [{ at: hoursAgo(1) }, { at: hoursAgo(23) }, { at: hoursAgo(25) }, { at: hoursAgo(48) }];
    // Default 24h window: the 25h and 48h old hits fall outside.
    expect(countHitsWithinWindow(hits, NOW)).toBe(2);
  });

  it('includes a hit exactly on the window boundary', () => {
    const hits = [{ at: new Date(NOW.getTime() - MODERATION_POLICY.windowMs) }];
    expect(countHitsWithinWindow(hits, NOW)).toBe(1);
  });

  it('honors a custom window', () => {
    const hits = [{ at: hoursAgo(1) }, { at: hoursAgo(2) }];
    expect(countHitsWithinWindow(hits, NOW, 90 * 60 * 1000)).toBe(1);
  });
  it('skips hits marked as non-strikes but counts legacy hits without the field', () => {
    const hits = [{ at: hoursAgo(1), strike: false }, { at: hoursAgo(2), strike: true }, { at: hoursAgo(3) }];
    expect(countHitsWithinWindow(hits, NOW)).toBe(2);
  });

  it('skips hits at or before the last admin decision', () => {
    const hits = [{ at: hoursAgo(1) }, { at: hoursAgo(2) }, { at: hoursAgo(3) }];
    expect(countHitsWithinWindow(hits, NOW, MODERATION_POLICY.windowMs, hoursAgo(2))).toBe(1);
  });
});

describe('moderationPolicy - isModerationStrike', () => {
  it('counts a provider refusal, which carries no categories', () => {
    expect(isModerationStrike({ categories: [] })).toBe(true);
  });

  it('never counts a self-harm or self-harm/intent flag, however confident', () => {
    expect(isModerationStrike({ categories: ['self-harm'], scores: { 'self-harm': 0.99 } })).toBe(false);
    expect(isModerationStrike({ categories: ['self-harm', 'self-harm/intent'] })).toBe(false);
  });

  it('never counts self-harm/instructions either', () => {
    expect(isModerationStrike({ categories: ['self-harm/instructions'] })).toBe(false);
    expect(
      isModerationStrike({ categories: ['self-harm/instructions'], scores: { 'self-harm/instructions': 0.99 } })
    ).toBe(false);
  });

  it('counts a category only at or above the score floor', () => {
    const floor = MODERATION_POLICY.strikeScoreFloor;
    expect(isModerationStrike({ categories: ['violence'], scores: { violence: floor - 0.01 } })).toBe(false);
    expect(isModerationStrike({ categories: ['violence'], scores: { violence: floor } })).toBe(true);
  });

  it('counts a category with no reported score (Bedrock)', () => {
    expect(isModerationStrike({ categories: ['VIOLENCE'] })).toBe(true);
  });

  it('counts a severe category below the score floor', () => {
    expect(isModerationStrike({ categories: ['sexual/minors'], scores: { 'sexual/minors': 0.1 } })).toBe(true);
  });

  it('counts when any non-exempt category clears the floor alongside an exempt one', () => {
    expect(
      isModerationStrike({ categories: ['self-harm', 'violence'], scores: { 'self-harm': 0.9, violence: 0.8 } })
    ).toBe(true);
  });
});

describe('moderationPolicy - isModerationBlock', () => {
  it.each([
    ['a weak flag', { categories: ['violence'], scores: { violence: 0.3 } }, false],
    ['a flag at the floor', { categories: ['violence'], scores: { violence: 0.7 } }, true],
    ['a strong flag', { categories: ['violence'], scores: { violence: 0.9 } }, true],
    ['a flag with no score', { categories: ['violence'] }, true],
    ['a weak welfare flag', { categories: ['self-harm'], scores: { 'self-harm': 0.1 } }, true],
    ['a weak severe flag', { categories: ['sexual/minors'], scores: { 'sexual/minors': 0.1 } }, true],
    ['a provider refusal', { categories: [] }, true],
    [
      'one of two categories over the floor',
      { categories: ['violence', 'hate'], scores: { violence: 0.2, hate: 0.8 } },
      true,
    ],
  ])('%s -> %s', (_label, flag, expected) => {
    expect(isModerationBlock(flag)).toBe(expected);
  });
});

describe('moderationPolicy - moderationStrikeWarning', () => {
  it('counts down the strikes left before the throttle', () => {
    expect(moderationStrikeWarning({ strike: true }, { hitsInWindow: 1, status: 'active' })).toMatch(/^2 more/);
    expect(moderationStrikeWarning({}, { hitsInWindow: 2, status: 'active' })).toMatch(/^One more/);
  });

  it('says nothing for a non-strike or an already restricted account', () => {
    expect(moderationStrikeWarning({ strike: false }, { hitsInWindow: 1, status: 'active' })).toBeNull();
    expect(moderationStrikeWarning({ strike: true }, { hitsInWindow: 3, status: 'throttled' })).toBeNull();
  });
});

describe('moderationPolicy - evaluateModerationPolicy', () => {
  it('does nothing below the throttle threshold', () => {
    expect(evaluateModerationPolicy(0)).toBe('none');
    expect(evaluateModerationPolicy(MODERATION_POLICY.throttleAt - 1)).toBe('none');
  });

  it('throttles at the throttle threshold', () => {
    expect(evaluateModerationPolicy(MODERATION_POLICY.throttleAt)).toBe('throttle');
    expect(evaluateModerationPolicy(MODERATION_POLICY.suspendAt - 1)).toBe('throttle');
  });

  it('flags for suspension at the suspend threshold', () => {
    expect(evaluateModerationPolicy(MODERATION_POLICY.suspendAt)).toBe('suspend_pending');
    expect(evaluateModerationPolicy(MODERATION_POLICY.suspendAt + 10)).toBe('suspend_pending');
  });
});

describe('moderationPolicy - moderationThrottleKey', () => {
  it('is namespaced per user', () => {
    expect(moderationThrottleKey('user-1')).toBe('moderation-throttle:user-1');
  });
});

describe('moderationPolicy - applyModerationHit', () => {
  let users: { recordModerationHit: Mock; setModerationStatus: Mock };
  const hit: IModerationHit = { at: NOW, categories: ['hate'], source: 'openai', questId: 'q-1' };

  // recordModerationHit returns a user whose in-window hit log has `count` entries at NOW.
  const userWith = (
    count: number,
    status: 'active' | 'throttled' | 'suspend_pending' | 'suspended' = 'active',
    throttledUntil: Date | null = null
  ) => ({
    id: 'user-1',
    moderation: { hits: Array.from({ length: count }, () => ({ at: NOW })), status, throttledUntil },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    users = { recordModerationHit: vi.fn(), setModerationStatus: vi.fn() };
  });

  it('takes no escalation action below the throttle threshold', async () => {
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.throttleAt - 1));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.recordModerationHit).toHaveBeenCalledWith('user-1', hit);
    expect(users.setModerationStatus).not.toHaveBeenCalled();
    expect(result).toMatchObject({ action: 'none', status: 'active', transitionedTo: null });
  });

  it('auto-throttles at the throttle threshold with a throttledUntil deadline', async () => {
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.throttleAt));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.setModerationStatus).toHaveBeenCalledWith('user-1', 'throttled', {
      automatic: true,
      throttledUntil: new Date(NOW.getTime() + MODERATION_POLICY.throttleDurationMs),
    });
    expect(result).toMatchObject({ action: 'throttle', status: 'throttled', transitionedTo: 'throttled' });
  });

  it('flags for suspension at the suspend threshold (no throttledUntil)', async () => {
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.suspendAt));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.setModerationStatus).toHaveBeenCalledWith('user-1', 'suspend_pending', {
      automatic: true,
      throttledUntil: null,
    });
    expect(result).toMatchObject({
      action: 'suspend_pending',
      status: 'suspend_pending',
      transitionedTo: 'suspend_pending',
    });
  });

  it('does not re-arm a throttle that is still active (avoids resetting the window on every hit)', async () => {
    // Already throttled, throttle still in force -> a fresh throttle-level hit must not reset it.
    const future = new Date(NOW.getTime() + 60 * 60 * 1000);
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.throttleAt, 'throttled', future));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.setModerationStatus).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'throttled', transitionedTo: null });
  });

  it('re-arms an expired throttle on a repeat offense in a new window', async () => {
    // Status still 'throttled' but the window lapsed; a fresh threshold breach must re-throttle.
    const past = new Date(NOW.getTime() - 60 * 60 * 1000);
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.throttleAt, 'throttled', past));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.setModerationStatus).toHaveBeenCalledWith('user-1', 'throttled', {
      automatic: true,
      throttledUntil: new Date(NOW.getTime() + MODERATION_POLICY.throttleDurationMs),
    });
    expect(result.status).toBe('throttled');
  });

  it('escalates an expired-throttle user straight to suspend_pending at the suspend threshold', async () => {
    const past = new Date(NOW.getTime() - 60 * 60 * 1000);
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.suspendAt, 'throttled', past));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.setModerationStatus).toHaveBeenCalledWith('user-1', 'suspend_pending', {
      automatic: true,
      throttledUntil: null,
    });
    expect(result.status).toBe('suspend_pending');
  });

  it('does not downgrade a suspend_pending user back to throttled', async () => {
    // Enough hits to throttle, but the user is already flagged for suspension.
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.throttleAt, 'suspend_pending'));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.setModerationStatus).not.toHaveBeenCalled();
    expect(result.status).toBe('suspend_pending');
  });

  it('never re-touches a human-confirmed suspended account from the automated path', async () => {
    users.recordModerationHit.mockResolvedValue(userWith(MODERATION_POLICY.suspendAt, 'suspended'));

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(users.setModerationStatus).not.toHaveBeenCalled();
    expect(result.status).toBe('suspended');
  });

  it('starts counting afresh after an admin decision', async () => {
    users.recordModerationHit.mockResolvedValue({
      id: 'user-1',
      moderation: {
        hits: [{ at: NOW }, { at: hoursAgo(2) }, { at: hoursAgo(3) }],
        status: 'active',
        throttledUntil: null,
        statusChangedAt: hoursAgo(1),
      },
    });
    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });
    expect(result).toMatchObject({ hitsInWindow: 1, action: 'none', transitionedTo: null });
    expect(users.setModerationStatus).not.toHaveBeenCalled();
  });

  it('treats a missing moderation subdocument as active', async () => {
    users.recordModerationHit.mockResolvedValue({ id: 'user-1' });

    const result = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });

    expect(result).toMatchObject({ hitsInWindow: 0, action: 'none', status: 'active' });
  });
});

describe('moderationPolicy - moderationEscalationAlert', () => {
  let users: { recordModerationHit: Mock; setModerationStatus: Mock };
  const ordinary: IModerationHit = { at: NOW, categories: ['hate'], source: 'openai' };
  const severe: IModerationHit = { at: NOW, categories: ['sexual', 'sexual/minors'], source: 'openai' };
  const userWith = (count: number, status: 'active' | 'throttled' | 'suspend_pending' | 'suspended' = 'active') => ({
    id: 'user-1',
    moderation: { hits: Array.from({ length: count }, () => ({ at: NOW })), status, throttledUntil: null },
  });
  const alertFor = async (hit: IModerationHit, user: ReturnType<typeof userWith>) => {
    users.recordModerationHit.mockResolvedValue(user);
    const decision = await applyModerationHit({ users, userId: 'user-1', hit, now: NOW });
    return moderationEscalationAlert('user-1', hit, decision);
  };

  beforeEach(() => {
    users = { recordModerationHit: vi.fn(), setModerationStatus: vi.fn() };
  });

  it('raises nothing for an ordinary single hit', async () => {
    expect(await alertFor(ordinary, userWith(1))).toBeNull();
  });

  it('raises nothing for an ordinary hit that only throttles', async () => {
    expect(await alertFor(ordinary, userWith(MODERATION_POLICY.throttleAt))).toBeNull();
  });

  it('alerts once on the transition into suspend_pending', async () => {
    expect(await alertFor(ordinary, userWith(MODERATION_POLICY.suspendAt))).toEqual({
      userId: 'user-1',
      reasons: ['suspend_pending'],
      categories: ['hate'],
      source: 'openai',
      hitsInWindow: MODERATION_POLICY.suspendAt,
    });
  });

  it('does not alert again on later hits while the user is already pending', async () => {
    expect(await alertFor(ordinary, userWith(MODERATION_POLICY.suspendAt + 1, 'suspend_pending'))).toBeNull();
  });

  it('alerts on every severe-category hit, whatever the status', async () => {
    for (const user of [userWith(1), userWith(2, 'suspend_pending'), userWith(3, 'suspended')]) {
      expect(await alertFor(severe, user)).toMatchObject({ reasons: ['severe_category'] });
    }
  });

  it('carries both reasons when a severe hit is also the one that tips the user into suspend_pending', async () => {
    expect(await alertFor(severe, userWith(MODERATION_POLICY.suspendAt))).toMatchObject({
      reasons: ['suspend_pending', 'severe_category'],
      categories: ['sexual', 'sexual/minors'],
    });
  });

  it('matches the severe category exactly, not by prefix', () => {
    const decision = { hitsInWindow: 1, transitionedTo: null, firstUnreviewedWelfareHit: false };
    expect(moderationEscalationAlert('user-1', { categories: ['sexual'], source: 'openai' }, decision)).toBeNull();
  });
});

describe('moderationPolicy - applyModerationHit bursts', () => {
  // An in-memory user that records hits newest first and stores status the way the real repository does:
  // only an admin (non-automatic) change stamps statusChangedAt.
  const memoryUsers = () => {
    const moderation = {
      hits: [] as IModerationHit[],
      status: 'active' as UserModerationStatus,
      statusChangedAt: null as Date | null,
      throttledUntil: null as Date | null,
    };
    return {
      moderation,
      recordModerationHit: async (_userId: string, hit: IModerationHit) => {
        moderation.hits.unshift(hit);
        return { moderation: { ...moderation, hits: [...moderation.hits] } } as never;
      },
      setModerationStatus: async (
        _userId: string,
        status: UserModerationStatus,
        options: { automatic?: boolean; throttledUntil?: Date | null; at?: Date } = {}
      ) => {
        moderation.status = status;
        moderation.throttledUntil = options.throttledUntil ?? null;
        if (!options.automatic) moderation.statusChangedAt = options.at ?? new Date();
        return null as never;
      },
    };
  };

  // Drives one hit per minute after NOW, scored the way the chat path scores it.
  const burst = async (
    users: ReturnType<typeof memoryUsers>,
    flags: { categories: string[]; scores?: Record<string, number> }[],
    startMinute = 0
  ) => {
    const results = [];
    for (const [i, flag] of flags.entries()) {
      const now = new Date(NOW.getTime() + (startMinute + i) * 60_000);
      const hit: IModerationHit = {
        at: now,
        categories: flag.categories,
        source: 'openai',
        strike: isModerationStrike(flag),
      };
      const decision = await applyModerationHit({ users, userId: 'user-1', hit, now });
      results.push({
        hit,
        decision,
        alert: moderationEscalationAlert('user-1', hit, decision),
        warning: moderationStrikeWarning(hit, decision),
      });
    }
    return results;
  };

  const scored = (categories: string[], score: number) => ({
    categories,
    scores: Object.fromEntries(categories.map(category => [category, score])),
  });

  it('leaves a self-harm-only burst active, with no strikes or warnings, and alerts welfare once', async () => {
    const users = memoryUsers();
    const labels = [
      ['self-harm'],
      ['self-harm/intent'],
      ['self-harm/instructions'],
      ['self-harm', 'self-harm/intent'],
      ['self-harm/instructions', 'self-harm'],
      ['self-harm', 'self-harm/intent', 'self-harm/instructions'],
    ];
    const results = await burst(
      users,
      labels.map(categories => scored(categories, 0.9))
    );

    expect(users.moderation.status).toBe('active');
    expect(results.map(r => r.decision.hitsInWindow)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(results.map(r => r.decision.firstUnreviewedWelfareHit)).toEqual([true, false, false, false, false, false]);
    expect(results.map(r => r.alert?.reasons ?? null)).toEqual([['welfare'], null, null, null, null, null]);
    expect(results.every(r => r.warning === null)).toBe(true);
  });

  it('still escalates a mixed burst on its violence hits, but never to suspend_pending', async () => {
    const users = memoryUsers();
    const mixed = {
      categories: ['self-harm/instructions', 'violence'],
      scores: { 'self-harm/instructions': 0.9, violence: 0.8 },
    };
    const results = await burst(users, [
      mixed,
      mixed,
      mixed,
      mixed,
      scored(['self-harm/instructions'], 0.9),
      scored(['self-harm', 'self-harm/intent'], 0.9),
    ]);

    expect(results.map(r => r.decision.status)).toEqual([
      'active',
      'active',
      'throttled',
      'throttled',
      'throttled',
      'throttled',
    ]);
    expect(results[5].decision.hitsInWindow).toBe(4);
    expect(results.map(r => r.alert?.reasons ?? null)).toEqual([['welfare'], null, null, null, null, null]);
  });

  it('still takes five violence hits to suspend_pending', async () => {
    const users = memoryUsers();
    const results = await burst(
      users,
      Array.from({ length: 5 }, () => scored(['violence'], 0.8))
    );

    expect(results.map(r => r.decision.status)).toEqual([
      'active',
      'active',
      'throttled',
      'throttled',
      'suspend_pending',
    ]);
    expect(results[4].alert?.reasons).toEqual(['suspend_pending']);
  });

  it('alerts welfare again on the first welfare hit after an admin returns the user to active', async () => {
    const users = memoryUsers();
    await burst(users, [scored(['self-harm'], 0.9), scored(['self-harm'], 0.9)]);
    await users.setModerationStatus('user-1', 'active', { at: new Date(NOW.getTime() + 10 * 60_000) });

    const results = await burst(users, [scored(['self-harm/intent'], 0.9), scored(['self-harm'], 0.9)], 20);

    expect(results.map(r => r.alert?.reasons ?? null)).toEqual([['welfare'], null]);
  });

  it('alerts welfare for a never-reviewed user whose only earlier self-harm hit is past the review window', async () => {
    const users = memoryUsers();
    users.moderation.hits.push({
      at: new Date(NOW.getTime() - MODERATION_WELFARE_REVIEW_WINDOW_MS - 60_000),
      categories: ['self-harm'],
      source: 'openai',
    });

    const results = await burst(users, [scored(['self-harm'], 0.9), scored(['self-harm'], 0.9)]);

    expect(results.map(r => r.alert?.reasons ?? null)).toEqual([['welfare'], null]);
  });
});

describe('moderationPolicy - welfare category matching', () => {
  it.each([
    { categories: ['self-harm'] },
    { categories: ['self-harm/intent'] },
    { categories: ['self-harm/instructions'] },
    { categories: ['violence', 'self-harm'] },
  ])('treats $categories as a welfare hit', ({ categories }) => {
    expect(isWelfareHit({ categories })).toBe(true);
  });

  // Exact labels only: a variant must fall through to the strike path, never into the welfare exemption.
  it.each([
    { categories: ['Self-Harm'] },
    { categories: ['SELF-HARM'] },
    { categories: ['self_harm'] },
    { categories: ['self-harm/other'] },
    { categories: ['selfharm'] },
    { categories: ['harassment/threatening'] },
    { categories: [] },
  ])('does not treat $categories as a welfare hit, and still strikes on it', ({ categories }) => {
    expect(isWelfareHit({ categories })).toBe(false);
    expect(isModerationStrike({ categories, scores: Object.fromEntries(categories.map(c => [c, 0.9])) })).toBe(true);
  });

  it('keeps the deprecated non-strike alias equal to the welfare list', () => {
    expect(MODERATION_NON_STRIKE_CATEGORIES).toBe(MODERATION_WELFARE_CATEGORIES);
  });
});
