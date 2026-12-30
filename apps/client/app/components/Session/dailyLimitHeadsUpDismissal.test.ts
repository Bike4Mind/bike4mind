import { beforeEach, describe, expect, it } from 'vitest';
import { dismissDailyLimitHeadsUp, isDailyLimitHeadsUpDismissed } from './dailyLimitHeadsUpDismissal';

const RESET = Date.parse('2026-11-25T00:00:00.000Z');

describe('dailyLimitHeadsUpDismissal', () => {
  beforeEach(() => window.localStorage.clear());

  it('stays dismissed for the UTC day it was dismissed in, not the next', () => {
    expect(isDailyLimitHeadsUpDismissed('u1', RESET)).toBe(false);
    dismissDailyLimitHeadsUp('u1', RESET);
    expect(isDailyLimitHeadsUpDismissed('u1', RESET)).toBe(true);
    expect(isDailyLimitHeadsUpDismissed('u1', RESET + 24 * 60 * 60 * 1000)).toBe(false);
  });

  it('is scoped to the user', () => {
    dismissDailyLimitHeadsUp('u1', RESET);
    expect(isDailyLimitHeadsUpDismissed('u2', RESET)).toBe(false);
  });
});
