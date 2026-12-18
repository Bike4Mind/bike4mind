import { describe, it, expect } from 'vitest';
import { siteListOfHost } from './siteListOfHost';

const config = (over: Partial<Parameters<typeof siteListOfHost>[1]> = {}) => ({
  trustedDomains: [],
  reviewDomains: [],
  blockedDomains: [],
  ...over,
});

describe('siteListOfHost', () => {
  it('finds an exact host and a subdomain of a listed parent', () => {
    expect(siteListOfHost('example.com', config({ trustedDomains: ['example.com'] }))).toBe('trusted');
    expect(siteListOfHost('blog.example.com', config({ trustedDomains: ['example.com'] }))).toBe('trusted');
  });

  it('does not match a lookalike suffix', () => {
    expect(siteListOfHost('evil-example.com', config({ trustedDomains: ['example.com'] }))).toBeNull();
  });

  it('lets a blocked parent win over a trusted entry', () => {
    expect(
      siteListOfHost(
        'blog.example.com',
        config({ trustedDomains: ['blog.example.com'], blockedDomains: ['example.com'] })
      )
    ).toBe('blocked');
  });

  it('prefers the longest entry between trusted and review, with a tie going to review', () => {
    expect(
      siteListOfHost('a.example.com', config({ trustedDomains: ['example.com'], reviewDomains: ['a.example.com'] }))
    ).toBe('review');
    expect(
      siteListOfHost('example.com', config({ trustedDomains: ['example.com'], reviewDomains: ['example.com'] }))
    ).toBe('review');
  });

  it('is null on no list', () => {
    expect(siteListOfHost('example.com', config())).toBeNull();
  });
});
