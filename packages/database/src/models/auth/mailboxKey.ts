import { createHash } from 'node:crypto';
import { linkMailboxOf } from '@bike4mind/common';

/**
 * A one-way key for the inbox an address delivers to (linkMailboxOf), so accounts on aliases of
 * one mailbox are found by index without the mailbox itself being stored beside them or returned.
 * Null for a missing address or one linkMailboxOf rejects.
 */
export function mailboxKeyOf(email: string | null | undefined): string | null {
  if (!email) return null;
  const mailbox = linkMailboxOf(email);
  return mailbox ? createHash('sha256').update(mailbox).digest('hex') : null;
}
