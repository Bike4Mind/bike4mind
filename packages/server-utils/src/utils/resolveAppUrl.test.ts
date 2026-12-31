import { describe, expect, it } from 'vitest';
import { resolveAppUrl } from './resolveAppUrl';

describe('resolveAppUrl', () => {
  it('prefers APP_URL', () => {
    expect(resolveAppUrl({ APP_URL: 'https://router.example', SERVER_DOMAIN: 'example.com' })).toBe(
      'https://router.example'
    );
  });

  it('derives the app origin from SERVER_DOMAIN when APP_URL is unset', () => {
    expect(resolveAppUrl({ SERVER_DOMAIN: 'example.com' })).toBe('https://app.example.com');
    expect(resolveAppUrl({ APP_URL: ' ', SERVER_DOMAIN: 'https://example.com/' })).toBe('https://app.example.com');
  });

  it('returns undefined when neither is set', () => {
    expect(resolveAppUrl({ SERVER_DOMAIN: '' })).toBeUndefined();
  });
});
