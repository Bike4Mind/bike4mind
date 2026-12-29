import { BILLING_ACCOUNT_HEADER, PERSONAL_BILLING_ACCOUNT } from '@bike4mind/common';
import { type Account, useSelectedAccount } from './selectedAccountStore';

/** The payer the account selector shows: an org id, `null` for personal credits, `undefined` when nothing is selected. */
export function accountBillingTarget(account: Account | null): string | null | undefined {
  if (!account) return undefined;
  return account.personal ? null : account.id;
}

/**
 * The header that tells the server which account pays, read at send time so a switch applies to the next
 * request. `api` attaches it to every call; a direct `fetch` to a paid route must spread it in.
 */
export function billingAccountHeaders(): Record<string, string> {
  const target = accountBillingTarget(useSelectedAccount.getState().selectedAccount);
  if (target === undefined) return {};
  return { [BILLING_ACCOUNT_HEADER]: target ?? PERSONAL_BILLING_ACCOUNT };
}
