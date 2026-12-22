import { describe, it, expect } from 'vitest';
import { DEFAULT_NEWSLETTER_THEME, NEWSLETTER_THEMES, getNewsletterTheme } from './themes';
import { LOGOS } from './logos';

describe('getNewsletterTheme', () => {
  it('returns the named theme and falls back to the default', () => {
    expect(getNewsletterTheme('bike4mind').name).toBe('Bike4Mind');
    for (const id of [undefined, '', 'nope', 'constructor']) {
      expect(getNewsletterTheme(id)).toBe(NEWSLETTER_THEMES[DEFAULT_NEWSLETTER_THEME]);
    }
  });

  it('only uses solid hex colours and logo keys the registry knows', () => {
    for (const theme of Object.values(NEWSLETTER_THEMES)) {
      expect(LOGOS[theme.logoKey]).toBeDefined();
      for (const [key, value] of Object.entries(theme)) {
        if (typeof value === 'string' && !key.startsWith('font') && !['name', 'scheme', 'logoKey'].includes(key)) {
          expect(value).toMatch(/^#[0-9a-f]{6}$/);
        }
      }
    }
  });
});
