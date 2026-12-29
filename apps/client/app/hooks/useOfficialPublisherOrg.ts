import { useMemo } from 'react';
import { canPublishAsOrganization, type IOrganizationDocument } from '@bike4mind/common';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetUserOrganizations } from '@client/app/hooks/data/organizations';

export type OfficialPublisherOrg = Pick<IOrganizationDocument, 'name' | 'logo' | 'slug'> & { id: string };

/**
 * The selected team, or the one named by `organizationId`, when the current user may publish as it; otherwise null.
 * Loads the team list only while `enabled`, since the share dialog that asks is mounted once per chat message. The
 * server checks again.
 */
export function useOfficialPublisherOrg(enabled: boolean, organizationId?: string | null): OfficialPublisherOrg | null {
  const userId = useUser(s => s.currentUser?.id);
  const selectedAccount = useSelectedAccount(s => s.selectedAccount);
  const selectedTeamId = selectedAccount && !selectedAccount.personal ? selectedAccount.id : null;
  const teamId = organizationId ?? selectedTeamId;
  const { data: organizations } = useGetUserOrganizations(enabled && teamId ? userId : undefined);

  return useMemo(() => {
    if (!enabled || !teamId || !userId) return null;
    const organization = organizations?.find(candidate => candidate.id === teamId);
    if (!organization || !canPublishAsOrganization(organization, userId)) return null;
    return { id: organization.id, name: organization.name, logo: organization.logo, slug: organization.slug };
  }, [enabled, teamId, userId, organizations]);
}
