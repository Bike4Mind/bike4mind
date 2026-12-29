import { useSelectedAccount } from '@client/app/components/Credits/AccountSelector';
import { useClientConfig } from '@client/app/hooks/data/clientConfig';

/**
 * Whether a chat can still be sent with no credits left, because the server continues it on a low-cost model.
 * Personal billing only: an organization's empty pool still stops the chat.
 */
export function useContinuesWithoutCredits(): boolean {
  const { selectedAccount } = useSelectedAccount();
  const { data: config } = useClientConfig();
  const isOrgAccount = !!selectedAccount && !selectedAccount.personal;
  return !isOrgAccount && config?.limits.continues_without_credits === true;
}
