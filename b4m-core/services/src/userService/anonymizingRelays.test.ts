import { describe, expect, it } from 'vitest';
import { anonymizingRelayOf } from './anonymizingRelays';

describe('anonymizingRelayOf', () => {
  it.each([
    ['the first address of a listed prefix', '104.28.0.0'],
    ['an address inside a listed prefix', '104.28.194.10'],
    ['the last address of a listed prefix', '104.28.255.255'],
    ['an IPv4-mapped IPv6 address inside a listed prefix', '::ffff:104.28.226.4'],
  ])('matches %s by IP', (_case, ip) => {
    expect(anonymizingRelayOf({ ip, asn: null })).toBe('cloudflare_relay');
  });

  it.each([
    ['just below a listed prefix', '104.27.255.255'],
    ['just above a listed prefix', '104.29.0.0'],
    ['a provider address outside its relay prefix', '104.16.1.1'],
    ['a residential address', '203.0.113.7'],
    ['an IPv6 address', '2001:db8::1'],
    ['an unparsable value', 'not-an-ip'],
  ])('does not match %s', (_case, ip) => {
    expect(anonymizingRelayOf({ ip, asn: 13335 })).toBeNull();
  });

  it('matches a relay-only ASN without an IP', () => {
    expect(anonymizingRelayOf({ ip: null, asn: 36183 })).toBe('icloud_private_relay');
  });

  it('matches nothing when neither IP nor ASN is known', () => {
    expect(anonymizingRelayOf({ ip: undefined, asn: undefined })).toBeNull();
  });
});
