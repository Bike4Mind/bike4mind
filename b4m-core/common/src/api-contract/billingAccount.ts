/**
 * Request header naming the account the web client's account selector shows: an organization id, or
 * PERSONAL_BILLING_ACCOUNT. Absent when nothing is selected, and the server then bills the saved payer.
 * Read for signed-in session callers only; an API key's payer is fixed on the key.
 */
export const BILLING_ACCOUNT_HEADER = 'X-Billing-Account';

/** The BILLING_ACCOUNT_HEADER value for the caller's own credits. */
export const PERSONAL_BILLING_ACCOUNT = 'personal';
