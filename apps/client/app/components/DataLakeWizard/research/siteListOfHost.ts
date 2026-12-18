import { hostMatchesDomain } from '@bike4mind/common';
import type { SiteListKey } from './siteListLabels';

export interface SiteListsOfConfig {
  trustedDomains: readonly string[];
  reviewDomains: readonly string[];
  blockedDomains: readonly string[];
}

/**
 * The list a host falls on under the server's match rule (sourceFilter.matchSource): blocked wins,
 * then the longest matching trusted or review entry, a tie going to review. Null when on no list.
 */
export function siteListOfHost(host: string, config: SiteListsOfConfig): SiteListKey | null {
  if (config.blockedDomains.some(domain => hostMatchesDomain(host, domain))) return 'blocked';
  const longest = (domains: readonly string[]) =>
    domains.reduce((best, domain) => (hostMatchesDomain(host, domain) ? Math.max(best, domain.length) : best), -1);
  const trusted = longest(config.trustedDomains);
  const review = longest(config.reviewDomains);
  if (trusted < 0 && review < 0) return null;
  return trusted > review ? 'trusted' : 'review';
}
