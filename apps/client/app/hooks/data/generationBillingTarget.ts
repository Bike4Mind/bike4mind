import type { CreateMusicGenerationBody, CreateVideoGenerationBody } from '@bike4mind/common';
import { useSelectedAccount } from '@client/app/components/Credits/AccountSelector';
import { accountBillingTarget } from '@client/app/components/Credits/billingAccountHeader';

// Bills the account the switcher shows, read at submit so a later switch is honoured. Read from the switcher's
// own store, not useLLM's organizationId mirror: login clears the mirror to null (personal) while the switcher
// keeps the team, and only a mounted sidenav re-syncs them. With no selection yet the field is omitted so the
// server falls back to the saved payer rather than billing personal credits by accident.
export function switcherBillingTarget(): Pick<
  CreateVideoGenerationBody & CreateMusicGenerationBody,
  'organization_id'
> {
  const target = accountBillingTarget(useSelectedAccount.getState().selectedAccount);
  return target === undefined ? {} : { organization_id: target };
}

export type PayerAccount = { name: string; personal: boolean };

/** Names who pays for a generation, or null when no account is selected (the server then picks the payer). */
export function payerLabel(account: PayerAccount | null): string | null {
  if (!account) return null;
  return account.personal ? 'your personal credits' : `${account.name} credits`;
}
