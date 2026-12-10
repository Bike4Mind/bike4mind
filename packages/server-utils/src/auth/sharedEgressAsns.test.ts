import { describe, expect, it } from 'vitest';
import { DATACENTER_ASNS } from './datacenterAsns';
import { MOBILE_CARRIER_ASNS, RELAY_ASNS, sharedEgressKindOf } from './sharedEgressAsns';

describe('sharedEgressKindOf', () => {
  it('classifies relay and carrier ASNs', () => {
    expect(sharedEgressKindOf(13335)).toBe('relay');
    expect(sharedEgressKindOf(21928)).toBe('carrier');
  });

  it('returns null for a datacenter, unlisted, missing or zero ASN', () => {
    expect(sharedEgressKindOf(16509)).toBeNull();
    expect(sharedEgressKindOf(64512)).toBeNull();
    expect(sharedEgressKindOf(null)).toBeNull();
    expect(sharedEgressKindOf(undefined)).toBeNull();
    expect(sharedEgressKindOf(0)).toBeNull();
  });

  it('keeps the shared-egress maps disjoint from each other and from DATACENTER_ASNS', () => {
    const shared = [...RELAY_ASNS.keys(), ...MOBILE_CARRIER_ASNS.keys()];
    expect(new Set(shared).size).toBe(shared.length);
    expect(shared.filter(asn => DATACENTER_ASNS.has(asn))).toEqual([]);
  });
});
