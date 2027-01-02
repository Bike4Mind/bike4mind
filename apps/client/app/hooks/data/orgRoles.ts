import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { OrgCustomRoleInput, OrgRolesView } from '@bike4mind/common';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';

export type OrgCustomRoleRow = OrgRolesView['customRoles'][number];

export const orgRolesKey = (orgId: string) => ['organizations', orgId, 'roles'] as const;

const base = (orgId: string) => `/api/organizations/${encodeURIComponent(orgId)}/roles`;

export function useOrgRoles(orgId: string) {
  return useQuery({
    queryKey: orgRolesKey(orgId),
    queryFn: async () => (await api.get<OrgRolesView>(base(orgId))).data,
    // The counts move with every role change on the Members tab.
    refetchOnMount: 'always',
  });
}

/** Shared by the three writes: each answers with the new list. Errors are shown in the dialog, not toasted. */
function useOrgRolesWrite<Input>(orgId: string, write: (input: Input) => Promise<OrgRolesView>, done: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSuccess: view => {
      queryClient.setQueryData(orgRolesKey(orgId), view);
      // The organization document carries the roles that decide every tab and control.
      void queryClient.invalidateQueries({ queryKey: ['organizations'] });
      void queryClient.invalidateQueries({ queryKey: ['users', 'organization', orgId] });
      toast.success(done);
    },
  });
}

export const useCreateOrgRole = (orgId: string) =>
  useOrgRolesWrite(
    orgId,
    async (input: OrgCustomRoleInput) => (await api.post<OrgRolesView>(base(orgId), input)).data,
    'Role created.'
  );

export const useUpdateOrgRole = (orgId: string) =>
  useOrgRolesWrite(
    orgId,
    async ({ roleId, patch }: { roleId: string; patch: Partial<OrgCustomRoleInput> }) =>
      (await api.patch<OrgRolesView>(`${base(orgId)}/${encodeURIComponent(roleId)}`, patch)).data,
    'Role updated.'
  );

export const useDeleteOrgRole = (orgId: string) =>
  useOrgRolesWrite(
    orgId,
    async (roleId: string) => (await api.delete<OrgRolesView>(`${base(orgId)}/${encodeURIComponent(roleId)}`)).data,
    'Role deleted.'
  );
