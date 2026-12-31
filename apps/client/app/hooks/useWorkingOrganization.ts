import { useMemo } from 'react';
import { resolveWorkingOrganization, type WorkingOrganization } from '@bike4mind/common';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { orgIdOfAccount } from '@client/app/components/datalake/lakeSourceShared';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetUserOrganizations } from '@client/app/hooks/data/organizations';

export type UserOrganization = { id: string; name: string };

export type UserWorkingOrganization = {
  /** Every organization the user belongs to, alphabetical. */
  organizations: UserOrganization[];
  working: WorkingOrganization;
  /** The organization to work in, or null when the user has none or has to pick one. */
  organization: UserOrganization | null;
  isLoading: boolean;
  isError: boolean;
  refetch: () => Promise<unknown>;
};

/**
 * The user's organizations and the one a team feature works in (resolveWorkingOrganization). Never decides
 * who pays, which is the selected account alone. `enabled: false` asks for nothing, for a page a signed-out
 * visitor can open.
 */
export function useWorkingOrganization(
  owningOrgId?: string | null,
  { enabled = true }: { enabled?: boolean } = {}
): UserWorkingOrganization {
  const userId = useUser(state => state.currentUser?.id);
  const selectedOrgId = useSelectedAccount(state => orgIdOfAccount(state.selectedAccount));
  const { data, isLoading, isError, refetch } = useGetUserOrganizations(enabled ? userId : undefined);

  return useMemo(() => {
    const organizations = (data ?? [])
      .map(({ id, name }) => ({ id: String(id), name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const working = resolveWorkingOrganization({
      owningOrgId,
      selectedOrgId,
      memberOrgIds: organizations.map(org => org.id),
    });
    const organization =
      working.status === 'resolved' ? (organizations.find(org => org.id === working.organizationId) ?? null) : null;
    return { organizations, working, organization, isLoading, isError: isError && !data, refetch };
  }, [data, owningOrgId, selectedOrgId, isLoading, isError, refetch]);
}
