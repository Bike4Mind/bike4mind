import {
  generatedSuffixes,
  patternPrefixes,
  suffixLengthAfterSharedPrefix,
  usernamePatterns,
} from '../usernamePattern';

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

/** Long enough that a counter, a year or a birth date never reads as a random suffix. */
const RANDOM_SERIES_MIN_SUFFIX = 8;

/**
 * Every group of accounts whose usernames are one alphabetic prefix plus a random suffix of the same
 * length, largest first. Stricter than sharedUsernamePattern, because it can decide a case with nothing
 * beside it: CAMPAIGN_MIN_ACCOUNTS+ of the suffixes must interleave digits and letters (usernamePatterns),
 * so numbered names never form a series. Once they do, a generated suffix of that length that happens to
 * be all digits, or letters then digits, belongs to the series too.
 */
export function randomUsernameSeries(
  accounts: readonly Pick<CampaignAccount, 'userId' | 'username'>[]
): ReadonlySet<string>[] {
  const bySeries = new Map<string, { userIds: Set<string>; interleaved: Map<string, string> }>();
  for (const { userId, username } of accounts) {
    if (!username) continue;
    const interleaved = new Set(usernamePatterns(username).map(({ prefix }) => prefix));
    for (const { prefix, suffixLength } of generatedSuffixes(username)) {
      if (suffixLength < RANDOM_SERIES_MIN_SUFFIX) continue;
      const key = `${prefix}:${suffixLength}`;
      const series = bySeries.get(key) ?? { userIds: new Set(), interleaved: new Map() };
      series.userIds.add(userId);
      if (interleaved.has(prefix)) series.interleaved.set(userId, username);
      bySeries.set(key, series);
    }
  }
  const largestFirst = [...bySeries.values()]
    .filter(
      ({ interleaved }) =>
        interleaved.size >= CAMPAIGN_MIN_ACCOUNTS &&
        // A split inside the shared word ("map" + "le7f3a9c") would count its letters as random ones.
        suffixLengthAfterSharedPrefix([...interleaved.values()]) >= RANDOM_SERIES_MIN_SUFFIX
    )
    .map(({ userIds }) => userIds)
    .sort((a, b) => b.size - a.size);
  // One series can be read with several prefix lengths; keep it once.
  return largestFirst.filter(
    (ids, index) => !largestFirst.slice(0, index).some(larger => [...ids].every(id => larger.has(id)))
  );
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
