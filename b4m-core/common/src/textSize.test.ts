import { describe, expect, it } from 'vitest';
import { DEFAULT_TEXT_SIZE, isTextSize, stepTextSize, TEXT_SIZES } from './textSize';

describe('textSize', () => {
  it('defaults to a step that exists', () => {
    expect(TEXT_SIZES).toContain(DEFAULT_TEXT_SIZE);
  });

  it('recognises only the defined steps', () => {
    expect(isTextSize(110)).toBe(true);
    expect(isTextSize(105)).toBe(false);
    expect(isTextSize('110')).toBe(false);
    expect(isTextSize(Number.NaN)).toBe(false);
  });

  it('steps to the neighbouring size and stops at either end', () => {
    expect(stepTextSize(100, 'larger')).toBe(110);
    expect(stepTextSize(100, 'smaller')).toBe(90);
    expect(stepTextSize(150, 'larger')).toBeNull();
    expect(stepTextSize(90, 'smaller')).toBeNull();
  });
});
