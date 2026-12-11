/**
 * Networks where many unrelated people share a small pool of egress IPs, so two signups on one IP
 * there say little about a shared operator. AS13335 also carries Cloudflare Workers egress, so it
 * is shared-egress rather than datacenter; a Workers script can still corroborate through an
 * uncommon sharedJa4 (one TLS stack) and the any-network ASN threshold (signupNetworkAlertMaxPerAsn),
 * though not the hosting one. No ASN here may also appear in DATACENTER_ASNS
 * (./datacenterAsns.ts). Keyed by ASN; the value is the operator.
 */
export const RELAY_ASNS: ReadonlyMap<number, string> = new Map([
  [13335, 'Cloudflare WARP / Private Relay'],
  [36183, 'Akamai Private Relay'],
  [20940, 'Akamai Private Relay'],
  [54113, 'Fastly Private Relay'],
]);

/** Mobile carriers whose subscribers sit behind carrier-grade NAT. Short and high-precision on purpose. */
export const MOBILE_CARRIER_ASNS: ReadonlyMap<number, string> = new Map([
  [21928, 'T-Mobile US'],
  [6167, 'Verizon Wireless'],
  [20057, 'AT&T Mobility'],
  [55836, 'Reliance Jio'],
  [45609, 'Bharti Airtel Mobile'],
  [12576, 'EE'],
  [25135, 'Vodafone UK'],
  [51207, 'Free Mobile'],
]);

export type SharedEgressKind = 'relay' | 'carrier';

export function sharedEgressKindOf(asn: number | null | undefined): SharedEgressKind | null {
  if (!asn) return null;
  if (RELAY_ASNS.has(asn)) return 'relay';
  if (MOBILE_CARRIER_ASNS.has(asn)) return 'carrier';
  return null;
}

/**
 * The only signals that corroborate a same-IP signup burst on a shared-egress network: an uncommon
 * shared JA4, a shared mailbox or lockstep timing ties the accounts beyond the IP, and a blocked or
 * deleted account on the IP is an outcome rare enough there to count. Read by the signup network
 * burst policy (apps/client/server/auth/signupNetworkAlerts.ts) and its replay.
 */
export const SHARED_EGRESS_CORROBORATIONS = [
  'sharedJa4',
  'sharedMailbox',
  'siblingBlocked',
  'siblingDeleted',
  'siblingLockstep',
] as const;
