import { useUser } from '@client/app/contexts/UserContext';
import { useIsFullyAuthenticated } from '@client/app/hooks/useAccessToken';
import { useGetUserOrganizations } from '@client/app/hooks/data/organizations';
import { useAccounts } from './AccountSelector';

function AccountSync({ userId }: { userId: string }) {
  const { selectedAccount } = useAccounts();
  // The server refuses an organization the member has left, so a selected one is rechecked while the app stays open.
  useGetUserOrganizations(userId, { keepFresh: !!selectedAccount && !selectedAccount.personal });
  return null;
}

/**
 * Keeps the selected account valid, and chat billing in step with it, on every signed-in page. The profile
 * menu runs the same useAccounts effects, but it is not mounted while the sidebar is closed.
 */
export function SelectedAccountSync() {
  const authenticated = useIsFullyAuthenticated();
  const userId = useUser(state => state.currentUser?.id);
  if (!authenticated || !userId) return null;
  return <AccountSync key={userId} userId={userId} />;
}
