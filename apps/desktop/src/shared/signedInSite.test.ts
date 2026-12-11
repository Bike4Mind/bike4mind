import { describe, expect, it } from 'vitest';
import { signedInSiteOf, signedInSiteRule } from './signedInSite';

describe('signedInSite', () => {
  it('round-trips a host', () => {
    expect(signedInSiteOf(signedInSiteRule('mail.example.com'))).toBe('mail.example.com');
  });

  it.each([
    'BrowserSite',
    'BrowserSite(*)',
    'BrowserSite(domain:*.example.com)',
    'WebFetch(domain:example.com)',
    'Bash(ls)',
  ])('reads no host from %s', rule => {
    expect(signedInSiteOf(rule)).toBeNull();
  });
});
