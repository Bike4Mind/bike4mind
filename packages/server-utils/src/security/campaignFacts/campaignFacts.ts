import { generatedSuffixes, patternPrefixes, suffixLengthAfterSharedPrefix } from '../usernamePattern';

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

const RANDOM_SERIES_MIN_SUFFIX = 8;
/** Switches between letters and digits. A structured id ("2021a001", "2023cs01") has two at most. */
const SHUFFLED_MIN_SWITCHES = 3;
/** With this many shuffled suffixes, one that came out as a plain number is the generator's, not a stranger's. */
const PLAIN_SUFFIX_MIN_SERIES = 10;
const YEAR = /(?:19|20)\d\d/;

const isShuffled = (suffix: string) =>
  (suffix.match(/\d(?=\p{L})|\p{L}(?=\d)/gu)?.length ?? 0) >= SHUFFLED_MIN_SWITCHES;

/** Suffixes of one length that differ in most places; ids counted up from one another do not. */
function unrelatedSuffixes(suffixes: Iterable<string>): string[] {
  const unrelated: string[] = [];
  for (const suffix of suffixes) {
    const differs = (other: string) =>
      [...suffix].filter((character, index) => character !== other[index]).length > suffix.length / 2;
    if (unrelated.every(differs)) unrelated.push(suffix);
  }
  return unrelated;
}

/** Where the letters and digits sit: "2k21co045" and "2k19ee312" are both "0a00aa000". */
const layoutOf = (suffix: string) => suffix.replace(/\d/g, '0').replace(/\p{L}/gu, 'a');

/** Whether one layout covers most suffixes: ids issued by one scheme share it, random ones rarely do. */
function followOneLayout(suffixes: readonly string[]): boolean {
  const counts = new Map<string, number>();
  for (const suffix of suffixes) counts.set(layoutOf(suffix), (counts.get(layoutOf(suffix)) ?? 0) + 1);
  return Math.max(0, ...counts.values()) > suffixes.length / 2;
}

type SeriesMember = { username: string; suffix: string };

/** Whether an ending that is not shuffled still belongs to a series: never a year or a date. */
function joinsSeries(suffix: string, shuffledCount: number): boolean {
  if (YEAR.test(suffix)) return false;
  return /\d\p{L}/u.test(suffix) || shuffledCount >= PLAIN_SUFFIX_MIN_SERIES;
}

/**
 * Every group of accounts whose usernames are one alphabetic prefix plus a random suffix of the same
 * length, largest first. Stricter than sharedUsernamePattern, because it can decide a case with nothing
 * beside it: CAMPAIGN_MIN_ACCOUNTS+ of the suffixes must be shuffled and unrelated to each other, with no
 * one letter-and-digit layout behind most of them, so numbered names, student ids and staff ids never
 * form a series.
 */
export function randomUsernameSeries(
  accounts: readonly Pick<CampaignAccount, 'userId' | 'username'>[]
): ReadonlySet<string>[] {
  const bySeries = new Map<string, Map<string, SeriesMember>>();
  for (const { userId, username } of accounts) {
    for (const { prefix, suffix, suffixLength } of username ? generatedSuffixes(username) : []) {
      if (!username || suffixLength < RANDOM_SERIES_MIN_SUFFIX) continue;
      const key = `${prefix}:${suffixLength}`;
      bySeries.set(key, (bySeries.get(key) ?? new Map()).set(userId, { username, suffix }));
    }
  }
  const largestFirst = [...bySeries.values()]
    .flatMap(members => {
      const shuffled = [...members.values()].filter(({ suffix }) => isShuffled(suffix));
      const suffixes = shuffled.map(({ suffix }) => suffix);
      if (unrelatedSuffixes(suffixes).length < CAMPAIGN_MIN_ACCOUNTS || followOneLayout(suffixes)) return [];
      // A split inside the shared word ("map" + "le7f3a9c") would count its letters as random ones.
      if (suffixLengthAfterSharedPrefix(shuffled.map(({ username }) => username)) < RANDOM_SERIES_MIN_SUFFIX) return [];
      const belongs = [...members].filter(
        ([, { suffix }]) => isShuffled(suffix) || joinsSeries(suffix, shuffled.length)
      );
      return [new Set(belongs.map(([userId]) => userId))];
    })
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
