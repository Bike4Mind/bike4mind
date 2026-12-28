import { isRandomLookingTag } from '@bike4mind/common';

/**
 * Splits a username into an alphabetic prefix and a generated suffix. The one implementation behind
 * campaign facts (./campaignFacts/campaignFacts.ts) and the signup count (./usernamePatternSignups.ts).
 */

const MIN_PREFIX_LETTERS = 3;
/** Longer than any real username. They have no limit of their own, and each prefix length costs a pass over the rest. */
const MAX_USERNAME_LENGTH = 128;
const SEPARATOR = /^[._-]/;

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
  if (username.length > MAX_USERNAME_LENGTH) return [];
  const value = username.normalize('NFC').trim().toLowerCase();
  if (PRODUCT_USERNAME_FORMATS.some(format => format.test(value))) return [];
  const letters = [...(/^\p{L}+/u.exec(value)?.[0] ?? '')];
  const prefixes: string[] = [];
  for (let length = MIN_PREFIX_LETTERS; length <= letters.length; length++) {
    const prefix = letters.slice(0, length).join('');
    if (isGeneratedSuffix(value.slice(prefix.length).replace(SEPARATOR, ''))) prefixes.push(prefix);
  }
  return prefixes;
}

/** Below this a shared suffix length is coincidence: a birth year is four digits. */
const MIN_SUFFIX_LENGTH = 6;

/** Six digits that read as a day, month and two-digit year, in any common order. */
const SHORT_DATE =
  /^(?:(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])\d\d|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d\d|\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

/**
 * Whether two strangers with the same first name could both end this way. A word, a word and a number, a
 * date or a phone-like number (7 digits or more) all can; a digit followed by a letter is what they lack.
 */
function isOrdinaryEnding(prefix: string, suffix: string, value: string): boolean {
  if (/\d\p{L}/u.test(suffix)) return false;
  // Digits after only part of the leading word ("jad" + "a410") are that word and a number.
  const followsWholeWord = !/^\p{L}/u.test(value.slice(prefix.length));
  return !(followsWholeWord && /^\d{6}$/.test(suffix) && !SHORT_DATE.test(suffix));
}

export type UsernamePattern = { prefix: string; suffixLength: number };

/** The prefix and suffix-length pairs a username fits, shortest prefix first; empty for ordinary names. */
export function usernamePatterns(username: string): UsernamePattern[] {
  const value = username.normalize('NFC').trim().toLowerCase();
  return patternPrefixes(username)
    .map(prefix => ({ prefix, suffix: value.slice(prefix.length).replace(SEPARATOR, '') }))
    .filter(({ prefix, suffix }) => suffix.length >= MIN_SUFFIX_LENGTH && !isOrdinaryEnding(prefix, suffix, value))
    .map(({ prefix, suffix }) => ({ prefix, suffixLength: suffix.length }));
}

/** Whether `username` fits any of `patterns`: same prefix and same suffix length. */
export function fitsUsernamePattern(username: string, patterns: readonly UsernamePattern[]): boolean {
  return usernamePatterns(username).some(({ prefix, suffixLength }) =>
    patterns.some(pattern => pattern.prefix === prefix && pattern.suffixLength === suffixLength)
  );
}
