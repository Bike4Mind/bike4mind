import { inboxAliasKey } from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';

/** Trim, lowercase and dedupe, so a repeated address is charged and processed once. */
export const normalizeInviteEmails = (emails: readonly string[]): string[] =>
  Array.from(new Set(emails.map(email => email.trim().toLowerCase())));

/**
 * The checks every user-initiated invite send shares: the sender's own email must be real, and the
 * list may not contain an alias of the sender's own inbox (it would let one person redeem their own invite).
 */
export function assertCanSendInvites(
  sender: { email?: string | null; emailVerified?: boolean | null; authProviders?: unknown[] | null },
  emails: readonly string[],
  action = 'referral invites'
): void {
  const hasOAuthProvider = (sender.authProviders?.length ?? 0) > 0;
  if (!sender.emailVerified && !hasOAuthProvider) {
    throw new BadRequestError(`Please verify your email address before sending ${action}`);
  }
  assertNoOwnAlias(sender, emails);
}

export function assertNoOwnAlias(sender: { email?: string | null }, emails: readonly string[]): void {
  const senderInbox = sender.email ? inboxAliasKey(sender.email) : null;
  if (senderInbox && emails.some(target => inboxAliasKey(target) === senderInbox)) {
    throw new BadRequestError('You cannot invite your own email address');
  }
}
