import { patternPrefixes } from '../usernamePattern';

/**
 * What a detection's accounts have in common beyond a device or network: usernames cut from one
 * pattern, one mail domain, and members already suspended for abuse. Computed here once for both
 * readers: the case brief (../detectionCaseBrief/caseBrief.ts) and the advisory assessment
 * (../abuseAssessment). Pure; loadCampaignFacts.ts reads the accounts.
 */

/** Fewer accounts than this sharing a pattern or a domain is coincidence, not a campaign. */
export const CAMPAIGN_MIN_ACCOUNTS = 3;

export type CampaignAccount = {
  userId: string;
  username: string | null;
  /** Registrable mail domain; null for public mail providers, privacy relays and missing addresses. */
  mailDomain: string | null;
  /** `mailDomain` is on the static disposable list or has a signup hold an admin blocked. */
  throwawayDomain: boolean;
  /** An admin suspended this account for abuse. */
  suspendedForAbuse: boolean;
};

export type DomainGroup = { domain: string; userIds: ReadonlySet<string> };

export type CampaignFacts = {
  /** The largest set of accounts whose usernames follow one pattern; empty below two. */
  usernamePattern: ReadonlySet<string>;
  /** Throwaway domains with their accounts, largest first. */
  throwawayDomains: readonly DomainGroup[];
  /** Non-public domains (throwaway ones included) with their accounts, largest first. */
  nonPublicDomains: readonly DomainGroup[];
  suspendedForAbuse: ReadonlySet<string>;
};

/** The largest set of accounts whose usernames are one alphabetic prefix plus a generated suffix. */
export function sharedUsernamePattern(
  accounts: readonly Pick<CampaignAccount, 'userId' | 'username'>[]
): ReadonlySet<string> {
  const byPrefix = new Map<string, Set<string>>();
  for (const { userId, username } of accounts) {
    for (const prefix of username ? patternPrefixes(username) : []) {
      byPrefix.set(prefix, (byPrefix.get(prefix) ?? new Set()).add(userId));
    }
  }
  const largest = [...byPrefix.values()].reduce((best, ids) => (ids.size > best.size ? ids : best), new Set<string>());
  return largest.size >= 2 ? largest : new Set();
}

/** Each non-public mail domain with its accounts, largest group first. */
export function groupByDomain(accounts: readonly Pick<CampaignAccount, 'userId' | 'mailDomain'>[]): DomainGroup[] {
  const byDomain = new Map<string, Set<string>>();
  for (const { userId, mailDomain } of accounts) {
    if (mailDomain) byDomain.set(mailDomain, (byDomain.get(mailDomain) ?? new Set()).add(userId));
  }
  return [...byDomain]
    .map(([domain, userIds]) => ({ domain, userIds }))
    .sort((a, b) => b.userIds.size - a.userIds.size || a.domain.localeCompare(b.domain));
}

export function campaignFacts(accounts: readonly CampaignAccount[]): CampaignFacts {
  return {
    usernamePattern: sharedUsernamePattern(accounts),
    throwawayDomains: groupByDomain(accounts.filter(account => account.throwawayDomain)),
    nonPublicDomains: groupByDomain(accounts),
    suspendedForAbuse: new Set(accounts.filter(account => account.suspendedForAbuse).map(account => account.userId)),
  };
}
