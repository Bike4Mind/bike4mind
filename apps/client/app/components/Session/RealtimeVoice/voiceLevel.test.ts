import { describe, it, expect } from 'vitest';
import { easeLevel, smoothLevel } from './voiceLevel';

describe('easeLevel', () => {
  it('covers a quarter of the way up and less of the way down each frame', () => {
    expect(easeLevel(0, 1)).toBeCloseTo(0.25);
    expect(easeLevel(1, 0)).toBeCloseTo(0.92);
  });

  it('stays put at the target', () => {
    expect(easeLevel(0.4, 0.4)).toBe(0.4);
  });
});

describe('smoothLevel', () => {
  it('spreads quiet speech over the range and caps loud speech at 1', () => {
    expect(smoothLevel(0, 0.09)).toBeCloseTo(0.25 * 0.3 * 1.4);
    expect(smoothLevel(1, 1)).toBe(1);
    expect(smoothLevel(0, 4)).toBeCloseTo(0.25);
  });

  it('treats a negative reading as silence', () => {
    expect(smoothLevel(0, -1)).toBe(0);
  });
});
