import { useSelectedAccount, type Account } from '@client/app/components/Credits/selectedAccountStore';
import { useUser } from '@client/app/contexts/UserContext';

/**
 * The team the viewer is working in, or null in a personal context. Only offer Team for the org the
 * server will accept: it gates team publishing and team pages on `user.organizationId`, so a multi-org
 * member who selected a different (still valid) org would be offered Team and then refused.
 */
export function useTeamOrg(): Account | null {
  const organizationId = useUser(state => state.currentUser?.organizationId);
  const selectedAccount = useSelectedAccount(state => state.selectedAccount);
  if (!selectedAccount || selectedAccount.personal) return null;
  return String(selectedAccount.id) === String(organizationId) ? selectedAccount : null;
}
