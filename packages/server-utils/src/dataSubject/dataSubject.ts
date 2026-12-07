/**
 * Who a data subject request is about. Dependency-free so the account purge can build one without
 * loading the registry walks (subjectMatcher.ts).
 */

/**
 * The person a data subject request names. `userId` is null for a requester with no account, and
 * then only `matchBy: 'email'` references are walked. `emails` holds every address that names the
 * person (an account's current and previous addresses, and any the request gives), as written.
 */
export type DataSubject = { userId: string | null; emails: readonly string[] };
export type AccountDataSubject = DataSubject & { userId: string };

/** The one form every email comparison uses, so the query and the in-process re-match agree. */
export const normaliseEmail = (email: string): string => email.trim().toLowerCase();

/** An account's subject: its current and previous addresses, plus any the request names. */
export function accountDataSubject(
  account: { id: string; email?: string | null; previousEmails?: readonly string[] | null },
  requestedEmails: readonly string[] = []
): AccountDataSubject {
  const current = account.email ? [account.email] : [];
  return { userId: account.id, emails: [...current, ...(account.previousEmails ?? []), ...requestedEmails] };
}

/** A requester with no account, named by email alone. Throws when no address is usable. */
export function emailOnlyDataSubject(emails: readonly string[]): DataSubject {
  if (!emails.some(email => normaliseEmail(email).length > 0)) {
    throw new Error('A data subject without an account needs at least one email address');
  }
  return { userId: null, emails };
}
