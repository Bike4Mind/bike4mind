import { describe, expect, it } from 'vitest';
import { computePoolMaxCredits } from './GearPromotionModel';

describe('computePoolMaxCredits', () => {
  it('covers every recipient when no first-N limit is set', () => {
    expect(computePoolMaxCredits({ amount: 250, recipients: 2_400 })).toBe(600_000);
  });

  it('covers only the first N people when that is fewer than the recipients', () => {
    expect(computePoolMaxCredits({ amount: 100, recipients: 2_400, maxClaims: 500 })).toBe(50_000);
    expect(computePoolMaxCredits({ amount: 100, recipients: 300, maxClaims: 500 })).toBe(30_000);
  });

  it('has no audience ceiling, and never computes a zero cap', () => {
    expect(computePoolMaxCredits({ amount: 1_000, recipients: 1_000_000 })).toBe(1_000_000_000);
    expect(computePoolMaxCredits({ amount: 250, recipients: 0 })).toBe(250);
  });
});
