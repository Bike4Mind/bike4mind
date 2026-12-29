import { describe, expect, it } from 'vitest';
import { captionFraction, requestCaptionFraction } from './captionSpace';

const WIDE = { width: 1920, height: 1080 };
const TALL = { width: 1080, height: 1920 };
const LINE = 'Plan the whole trip with your friends in one place today.';

describe('captionFraction', () => {
  it('grows with the rows the line wraps onto, most in a tall frame', () => {
    expect(captionFraction(LINE, TALL)).toBeGreaterThan(captionFraction(LINE, WIDE));
    expect(captionFraction(LINE, TALL)).toBeGreaterThan(captionFraction('Plan it.', TALL));
  });

  it('keeps a floor without a line, and never takes more than half the frame', () => {
    expect(captionFraction(undefined, TALL)).toBe(0.22);
    expect(captionFraction(LINE.repeat(10), TALL)).toBe(0.5);
  });

  it('uses the line of a template shot only while captions are on', () => {
    expect(requestCaptionFraction({ line: LINE, options: { captions: true } }, TALL)).toBe(captionFraction(LINE, TALL));
    expect(requestCaptionFraction({ line: LINE, options: { captions: false } }, TALL)).toBe(0.22);
  });
});
