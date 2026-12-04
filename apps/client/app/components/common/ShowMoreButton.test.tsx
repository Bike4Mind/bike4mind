import { describe, expect, it } from 'vitest';
import { showMoreLinesLabel } from './ShowMoreButton';

describe('showMoreLinesLabel', () => {
  it('uses the singular for one hidden line', () => {
    expect(showMoreLinesLabel(1)).toBe('Show 1 more line');
  });

  it('uses the plural otherwise', () => {
    expect(showMoreLinesLabel(2)).toBe('Show 2 more lines');
    expect(showMoreLinesLabel(9)).toBe('Show 9 more lines');
  });
});
