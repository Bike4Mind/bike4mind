import {
  canonicalizeEmail,
  emailDomainOf,
  plusAddressTagOf,
  isRandomLookingTag,
  personalEmailProviders,
  regionalPersonalEmailProviders,
} from '@bike4mind/common';
import { isPrivacyRelayDomain, signupDomain } from '@bike4mind/services/userService/disposableEmail';
import { looksGeneratedLocalPart } from '@bike4mind/services/userService/signupRiskScore';
import { truncateIp } from '../utils/ip';

/**
 * Shared account traits and email-shape signals for review; none establishes common ownership alone. Shared by
 * the signup network burst detector (apps/client/server/auth/signupNetworkAlerts.ts), the
 * advisory abuse assessment's account profile (packages/server-utils/src/security/abuseAssessment)
 * and the auto-containment link rules (packages/server-utils/src/security/autoContainment).
 * Pure: callers load the accounts.
 */

/**
 * Consumer mail providers: millions of unrelated people share these domains, so a shared domain
 * here links nothing (a shared mailbox still does).
 */
export const CONSUMER_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  ...personalEmailProviders,
  ...regionalPersonalEmailProviders,
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'protonmail.ch',
  'pm.me',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'web.de',
  'mail.com',
  'mail.ru',
  'yandex.com',
  'yandex.ru',
  'qq.com',
  '163.com',
  '126.com',
  'naver.com',
  'zoho.com',
  'fastmail.com',
  'fastmail.fm',
  'tutanota.com',
  'comcast.net',
  'att.net',
  'sbcglobal.net',
  'verizon.net',
  'bellsouth.net',
  'cox.net',
  'charter.net',
  'earthlink.net',
  'btinternet.com',
  'sky.com',
  'virginmedia.com',
  't-online.de',
  'freenet.de',
  'orange.fr',
  'free.fr',
  'sfr.fr',
  'laposte.net',
  'wanadoo.fr',
  'libero.it',
  'virgilio.it',
  'alice.it',
  'foxmail.com',
  'rambler.ru',
  'seznam.cz',
  'wp.pl',
  'o2.pl',
  'interia.pl',
  'rediffmail.com',
  'hey.com',
]);

export const isConsumerMailDomain = (domain: string): boolean =>
  CONSUMER_MAIL_DOMAINS.has(domain) || /^(hotmail|outlook|live|yahoo)\.[a-z.]+$/.test(domain);

/** The registrable domain one person or organization controls; null for public mail and privacy relays. */
export function privateMailDomain(email: string | null): string | null {
  const domain = email ? signupDomain(email.trim().toLowerCase()) : null;
  return domain && !isConsumerMailDomain(domain) && !isPrivacyRelayDomain(domain) ? domain : null;
}

export type EmailPatternSignals = {
  plusAddressed: boolean;
  /** Uses the shared provider-aware plus-tag heuristic; a soft context signal only. */
  randomLookingPlusTag: boolean;
  /** The local part (tag aside) is a name with a hex counter, as signupRiskScore reads it. */
  generatedLocalPart: boolean;
  consumerMailDomain: boolean;
};

export function emailPatternSignals(email: string | null): EmailPatternSignals | null {
  if (!email) return null;
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  const domain = emailDomainOf(normalized);
  if (at <= 0 || !domain) return null;
  const local = normalized.slice(0, at);
  const plus = local.indexOf('+');
  const tag = plusAddressTagOf(normalized);
  const base = plus > 0 ? local.slice(0, plus) : local;
  return {
    plusAddressed: tag !== null,
    randomLookingPlusTag: tag !== null && isRandomLookingTag(tag),
    generatedLocalPart: looksGeneratedLocalPart(`${base}@${domain}`),
    consumerMailDomain: isConsumerMailDomain(domain),
  };
}

export const ACCOUNT_LINK_KINDS = ['signupIp', 'ja4', 'mailbox', 'mailDomain'] as const;
export type AccountLinkKind = (typeof ACCOUNT_LINK_KINDS)[number];

export type LinkableAccount = {
  email: string | null;
  signupIp: string | null;
  signupJa4: string | null;
};

export type AccountLinkKeys = {
  signupIp: string | null;
  ja4: string | null;
  /** The delivering inbox (plus tags and Gmail dots folded), see canonicalizeEmail. */
  mailbox: string | null;
  /** Only for a domain one organization owns: null for consumer mail and privacy relays. */
  mailDomain: string | null;
};

export function accountLinkKeys(account: LinkableAccount): AccountLinkKeys {
  const domain = account.email ? emailDomainOf(account.email.trim().toLowerCase()) : null;
  return {
    // Retention truncates old signup IPs to a prefix, which many unrelated accounts share.
    signupIp: account.signupIp && truncateIp(account.signupIp) !== account.signupIp ? account.signupIp : null,
    ja4: account.signupJa4 || null,
    mailbox: account.email ? canonicalizeEmail(account.email) : null,
    mailDomain: domain && !isConsumerMailDomain(domain) && !isPrivacyRelayDomain(domain) ? domain : null,
  };
}

/**
 * The traits two accounts share; empty when unrelated. A JA4 is shared by everyone on the same
 * browser build, so it is reported only beside another shared trait and never links on its own.
 */
export function sharedLinkKinds(a: LinkableAccount, b: LinkableAccount): AccountLinkKind[] {
  const keysA = accountLinkKeys(a);
  const keysB = accountLinkKeys(b);
  const shared = ACCOUNT_LINK_KINDS.filter(kind => {
    const value = keysA[kind];
    return value !== null && value === keysB[kind];
  });
  return shared.some(kind => kind !== 'ja4') ? shared : [];
}
