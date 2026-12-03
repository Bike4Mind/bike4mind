import { describe, expect, it } from 'vitest';
import { AMBIENT_WASH, ambientGlow } from './ambientGlow';

describe('ambientGlow', () => {
  it('keeps the sign-in screen glow it was lifted from', () => {
    expect(ambientGlow()).toBe(
      'radial-gradient(ellipse at 50% 35%, var(--joy-palette-primary-softBg) 0%, transparent 65%)'
    );
  });

  it('moves only the horizontal centre for screens with a side column', () => {
    expect(ambientGlow('60%')).toContain('ellipse at 60% 35%');
  });

  it('builds the wash from the same theme token, so light and dark each get their own tint', () => {
    expect(AMBIENT_WASH).toContain('var(--joy-palette-primary-softBg)');
    expect(AMBIENT_WASH).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});
