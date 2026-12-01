import { useQuery } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { api } from '@client/app/contexts/ApiContext';

export const orgSpacesKey = (orgId: string) => ['organizations', orgId, 'spaces'] as const;

export type OrgSpacePerson = {
  userId: string;
  username: string | null;
  avatar: string | null;
  role: 'owner' | 'admin' | 'member';
  joinedVia: 'invite' | 'link' | 'domain' | null;
  joinedAt: string | null;
  inOrg: boolean;
  /** Present only when the person is a member of this organization. */
  email?: string;
};

export type OrgSpaceRow = {
  id: string;
  name: string;
  description: string | null;
  owner: OrgSpacePerson;
  memberCount: number;
  orgMemberCount: number;
  domainCount: number;
  createdAt: string;
};

export type OrgSpaceList = { spaces: OrgSpaceRow[]; truncated: boolean };

export type OrgSpaceDetail = {
  space: {
    id: string;
    name: string;
    description: string | null;
    createdAt: string;
    owner: OrgSpacePerson;
    members: OrgSpacePerson[];
  };
  domains: Array<{ id: string; domain: string; status: string }>;
};

const base = (orgId: string) => `/api/organizations/${encodeURIComponent(orgId)}/spaces`;

export function useOrgSpaces(orgId: string) {
  return useQuery({
    queryKey: [...orgSpacesKey(orgId), 'list'],
    queryFn: async () => (await api.get<OrgSpaceList>(base(orgId))).data,
  });
}

export function useOrgSpace(orgId: string, spaceId: string | null) {
  return useQuery({
    queryKey: [...orgSpacesKey(orgId), 'detail', spaceId],
    enabled: !!spaceId,
    queryFn: async () =>
      (await api.get<OrgSpaceDetail>(`${base(orgId)}/${encodeURIComponent(spaceId as string)}`)).data,
    retry: (count, error) =>
      !(isAxiosError(error) && (error.response?.status === 400 || error.response?.status === 404)) && count < 2,
  });
}
