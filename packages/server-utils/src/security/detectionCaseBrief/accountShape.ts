import { emailDomainOf, isRandomLookingTag, plusAddressTagOf, type DetectionCaseShape } from '@bike4mind/common';
import { userService } from '@bike4mind/services';

/**
 * The address and username shape flags a case brief reads (caseBrief.ts). Pure apart from the
 * static disposable-domain list. Each flag is a farming marker, never evidence of common ownership
 * on its own: the brief only concludes abuse when accounts also share a device, or 3+ share one throwaway
 * domain with evidence of their own. The loader also sets disposableDomain for a held signup domain.
 */

const GMAIL_DOMAINS: ReadonlySet<string> = new Set(['gmail.com', 'googlemail.com']);
const KEYBOARD_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'] as const;
/** Names hold short runs (erty in "robertyoung"); five neighbouring keys in a row is a mash. */
const KEYBOARD_MASH_RUN = 5;

function rowRuns(row: string): string[] {
  const runs: string[] = [];
  for (let start = 0; start + KEYBOARD_MASH_RUN <= row.length; start++) {
    const run = row.slice(start, start + KEYBOARD_MASH_RUN);
    runs.push(run, [...run].reverse().join(''));
  }
  return runs;
}

const KEYBOARD_MASH_RUNS: readonly string[] = KEYBOARD_ROWS.flatMap(rowRuns);

/** A real name rarely splits into this many dotted parts, most of them single letters. */
const DOTTED_GMAIL_MIN_SEGMENTS = 4;

const normalizeEmail = (email: string) => email.normalize('NFC').trim().toLowerCase();

function localPartOf(email: string): string | null {
  const at = email.lastIndexOf('@');
  return at > 0 ? email.slice(0, at) : null;
}

/** `ab***@example.test`; the domain stays readable because domain patterns are part of the case. */
export function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const normalized = normalizeEmail(email);
  const local = localPartOf(normalized);
  const domain = emailDomainOf(normalized);
  if (!local || !domain) return null;
  const visible = local.length > 2 ? 2 : 1;
  return `${local.slice(0, visible)}***@${domain}`;
}

export function isDottedGmailVariant(email: string): boolean {
  const normalized = normalizeEmail(email);
  const domain = emailDomainOf(normalized);
  const local = localPartOf(normalized);
  if (!domain || !local || !GMAIL_DOMAINS.has(domain)) return false;
  const segments = local.split('+')[0].split('.');
  if (segments.length < DOTTED_GMAIL_MIN_SEGMENTS) return false;
  const singleLetters = segments.filter(segment => segment.length === 1).length;
  return singleLetters * 2 >= segments.length;
}

/** A per-user subdomain of a privacy relay; the relay's own domain is how real people hide an inbox. */
export function isAliasSubdomain(domain: string): boolean {
  return userService.isPrivacyRelayDomain(domain) && !userService.PRIVACY_RELAY_DOMAINS.has(domain);
}

/** A run of KEYBOARD_MASH_RUN neighbouring keys on one row, either direction (asdfg, qwert, lkjhg). */
export function isKeyboardMash(username: string | null): boolean {
  if (!username) return false;
  const value = username.trim().toLowerCase();
  return KEYBOARD_MASH_RUNS.some(run => value.includes(run));
}

function hasRandomPlusTag(email: string): boolean {
  const tag = plusAddressTagOf(email);
  return tag !== null && isRandomLookingTag(tag);
}

function isGeneratedLocalPart(email: string): boolean {
  const local = localPartOf(email);
  const domain = emailDomainOf(email);
  return !!local && !!domain && userService.looksGeneratedLocalPart(`${local.split('+')[0]}@${domain}`);
}

export function accountShape(email: string | null, username: string | null): DetectionCaseShape {
  const keyboardMashUsername = isKeyboardMash(username);
  const normalized = email ? normalizeEmail(email) : null;
  const domain = normalized ? emailDomainOf(normalized) : null;
  if (!normalized || !domain) {
    return {
      randomPlusTag: false,
      dottedGmail: false,
      disposableDomain: false,
      aliasDomain: false,
      generatedLocalPart: false,
      keyboardMashUsername,
    };
  }
  return {
    randomPlusTag: hasRandomPlusTag(normalized),
    dottedGmail: isDottedGmailVariant(normalized),
    disposableDomain: userService.isDisposableEmail(normalized),
    aliasDomain: isAliasSubdomain(domain),
    generatedLocalPart: isGeneratedLocalPart(normalized),
    keyboardMashUsername,
  };
}
