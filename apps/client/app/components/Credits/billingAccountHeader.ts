import { BILLING_ACCOUNT_HEADER, PERSONAL_BILLING_ACCOUNT } from '@bike4mind/common';
import { type Account, useSelectedAccount } from './selectedAccountStore';

/** The payer the account selector shows: an org id, `null` for personal credits, `undefined` when nothing is selected. */
export function accountBillingTarget(account: Account | null): string | null | undefined {
  if (!account) return undefined;
  return account.personal ? null : account.id;
}

/** `null` when nothing is selected, which the server reads differently from Personal. */
function headerValueOf(account: Account | null): string | null {
  const target = accountBillingTarget(account);
  return target === undefined ? null : (target ?? PERSONAL_BILLING_ACCOUNT);
}

/**
 * The header that tells the server which account pays, read at send time so a switch applies to the next
 * request. `api` attaches it to every call; a direct `fetch` to a paid route must spread it in.
 */
export function billingAccountHeaders(): Record<string, string> {
  const value = headerValueOf(useSelectedAccount.getState().selectedAccount);
  return value === null ? {} : { [BILLING_ACCOUNT_HEADER]: value };
}

/** The value billingAccountHeaders sends, for the query key of a list the server builds per account. */
export const useBillingAccountKey = (): string | null =>
  useSelectedAccount(state => headerValueOf(state.selectedAccount));
