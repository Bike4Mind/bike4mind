import { isRandomLookingTag } from '@bike4mind/common';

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

const MIN_PREFIX_LETTERS = 3;

/**
 * Formats the product builds itself, where a shared shape says nothing about the person. Keep in sync
 * with createOAuthUser.ts (`base-<6 hex>` and `user-<8 hex>`; its `base 2` has a space, which never
 * matches a pattern), bulk-create-users.ts and reg-invites/migrate.ts (`user-<8 hex>`),
 * personaAccounts.ts and orgServiceAccount.ts.
 */
const PRODUCT_USERNAME_FORMATS: readonly RegExp[] = [
  /-[0-9a-f]{6}$/,
  /^user-[0-9a-f]{8}$/,
  /^persona-/,
  /^org-service-account-/,
];

/** A whole suffix that is a number, a hex counter or a random string; never a word or a name. */
function isGeneratedSuffix(suffix: string): boolean {
  if (/^\d+$/.test(suffix)) return true;
  if (/^[0-9a-f]{4,}$/.test(suffix)) {
    // One digit in a short run also ends ordinary handles ("abe1"); a longer run needs only one.
    return suffix.replace(/\D/g, '').length >= (suffix.length >= 6 ? 1 : 2);
  }
  return isRandomLookingTag(suffix);
}

/**
 * Every alphabetic prefix whose remainder is a generated suffix. Several, because a hex suffix can
 * start with letters: only the other accounts show where the shared prefix ends.
 */
export function patternPrefixes(username: string): string[] {
  const value = username.normalize('NFC').trim().toLowerCase();
  if (PRODUCT_USERNAME_FORMATS.some(format => format.test(value))) return [];
  const letters = [...(/^\p{L}+/u.exec(value)?.[0] ?? '')];
  const prefixes: string[] = [];
  for (let length = MIN_PREFIX_LETTERS; length <= letters.length; length++) {
    const prefix = letters.slice(0, length).join('');
    if (isGeneratedSuffix(value.slice(prefix.length).replace(/^[._-]/, ''))) prefixes.push(prefix);
  }
  return prefixes;
}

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

function groupByDomain(accounts: readonly CampaignAccount[]): DomainGroup[] {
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
