import { User } from '@bike4mind/database';
import { accountDataSubject, normaliseEmail, type AccountDataSubject } from './dataSubject';

type AccountEmails = { id: string; email?: string | null; previousEmails?: readonly string[] | null };

/** The collation every `accountsHoldingEmailsFilter` query must run with, so it seeks email_ci and user_previousEmails_ci. */
export const ACCOUNT_EMAIL_COLLATION = { locale: 'en', strength: 2 } as const;

/**
 * A filter for the accounts holding any of `emails` (normalised), as their current address or a
 * previous one. `email` is stored as written, in any case, hence the case-insensitive collation.
 */
export function accountsHoldingEmailsFilter(emails: readonly string[]): Record<string, unknown> {
  // The $type keeps the query inside email_ci's partial filter, which an $in alone does not prove.
  return { $or: [{ email: { $in: emails, $type: 'string' } }, { previousEmails: { $in: emails } }] };
}

/**
 * `accountDataSubject`, less each previous address another account holds now or has held. An
 * address is not reserved once released, so it may since name someone else, whose records this
 * account's erasure must not delete and whose export it must not receive.
 */
export async function resolveAccountDataSubject(
  account: AccountEmails,
  requestedEmails: readonly string[] = []
): Promise<AccountDataSubject> {
  const previous = [...new Set((account.previousEmails ?? []).map(normaliseEmail))].filter(email => email.length > 0);
  if (previous.length === 0) return accountDataSubject(account, requestedEmails);
  const others = await User.find(
    { _id: { $ne: account.id }, ...accountsHoldingEmailsFilter(previous) },
    { email: 1, previousEmails: 1 }
  )
    .collation(ACCOUNT_EMAIL_COLLATION)
    .setOptions({ includeDeleted: true })
    .lean<Array<{ email?: string | null; previousEmails?: string[] }>>();
  const held = new Set(
    others.flatMap(other => [other.email ?? '', ...(other.previousEmails ?? [])].map(normaliseEmail))
  );
  return accountDataSubject(
    { ...account, previousEmails: previous.filter(email => !held.has(email)) },
    requestedEmails
  );
}
