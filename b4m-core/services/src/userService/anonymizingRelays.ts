import { BlockList, isIPv4, isIPv6 } from 'node:net';
import type { AnonymizingRelayProvider } from '@bike4mind/common';

/**
 * Consumer relay egress: privacy relays that hide the client's own network behind a shared egress
 * address. Neither a datacenter (packages/server-utils/src/auth/datacenterAsns.ts) nor necessarily
 * labeled anonymous by the edge, so it is matched here from lists we maintain.
 *
 * Kept high-precision like the datacenter list: only ASNs that carry nothing but relay egress, and
 * prefixes announced on their own for relay egress inside a provider's wider network. Plenty of
 * legitimate people use these relays, so the match is one weighted signal, never a verdict.
 */

/** ASNs whose whole address space is relay egress. */
export const ANONYMIZING_RELAY_ASNS: ReadonlyMap<number, AnonymizingRelayProvider> = new Map([
  // Akamai's stub AS for iCloud Private Relay egress.
  [36183, 'icloud_private_relay'],
]);

/** Relay egress prefixes inside a provider network that also serves other traffic. */
export const ANONYMIZING_RELAY_PREFIXES: readonly { cidr: string; provider: AnonymizingRelayProvider }[] = [
  // Announced separately from the CDN ranges; WARP and Cloudflare's iCloud Private Relay egress.
  { cidr: '104.28.0.0/16', provider: 'cloudflare_relay' },
];

const prefixLists = ANONYMIZING_RELAY_PREFIXES.map(({ cidr, provider }) => {
  const [network, bits] = cidr.split('/');
  const list = new BlockList();
  list.addSubnet(network, Number(bits), isIPv6(network) ? 'ipv6' : 'ipv4');
  return { list, provider };
});

/** IPv4-mapped IPv6 (::ffff:a.b.c.d) as some proxies forward it, back to dotted IPv4. */
const unmapIpv4 = (ip: string) => {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return mapped ? mapped[1] : ip;
};

/**
 * The relay provider a network belongs to, or null when it matches no listed relay. The ASN is
 * checked first since it needs no IP; an unparsable IP simply does not match a prefix.
 */
export function anonymizingRelayOf({
  ip,
  asn,
}: {
  ip: string | null | undefined;
  asn: number | null | undefined;
}): AnonymizingRelayProvider | null {
  if (asn != null) {
    const byAsn = ANONYMIZING_RELAY_ASNS.get(asn);
    if (byAsn) return byAsn;
  }
  if (!ip) return null;
  const address = unmapIpv4(ip.trim());
  const type = isIPv4(address) ? 'ipv4' : isIPv6(address) ? 'ipv6' : null;
  if (!type) return null;
  return prefixLists.find(({ list }) => list.check(address, type))?.provider ?? null;
}
