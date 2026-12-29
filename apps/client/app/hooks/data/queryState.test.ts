import { describe, expect, it } from 'vitest';
import { hasFailedWithoutData } from './queryState';

describe('hasFailedWithoutData', () => {
  it('is false before any failure', () => {
    expect(hasFailedWithoutData({ data: undefined, errorUpdateCount: 0 })).toBe(false);
  });

  it('is true after a failure with no data, also while a retry pends', () => {
    expect(hasFailedWithoutData({ data: undefined, errorUpdateCount: 1 })).toBe(true);
  });

  it('is false once data is there, even after an earlier failure', () => {
    expect(hasFailedWithoutData({ data: [], errorUpdateCount: 2 })).toBe(false);
  });
});
