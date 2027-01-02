import { FC, useMemo } from 'react';
import { Autocomplete, Card, FormControl, FormHelperText, FormLabel, Stack, Typography } from '@mui/joy';
import {
  IOrganizationDocument,
  IUserDocument,
  WithId,
  canAssignOrgRole,
  orgAclRowConfersMembership,
} from '@bike4mind/common';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useGetOrganizationUsers } from '@client/app/hooks/data/user';
import { setOrganizationAdmins, setOrganizationPublishers } from '@client/app/utils/groupsAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import { useUser } from '@client/app/contexts/UserContext';
import { canManageOrgGroups } from '@client/app/routes/organizations/orgTabAccess';
import { OrganizationGroupsList } from './OrganizationGroupsList';
import OrgPublishersEditor from './OrgPublishersEditor';
import OrgFormSaveBar from './OrgFormSaveBar';
import { useStagedIds } from './useStagedIds';

interface OrganizationGroupsProps {
  organization: WithId<IOrganizationDocument>;
  /** `manageRoles`: the right to appoint managers and publishers. */
  canSetAdmins: boolean;
}

/**
 * Customer-side group management (org-groups #1172, Phase 5). The route opens the tab for `manageRoles`,
 * which appoints managers and publishers, and for `manageMembers`, which manages the groups through the
 * shared OrganizationGroupsList; each sees only its own part. Assignment is scoped to org members; the write-path invariant is enforced
 * server-side.
 */
const OrganizationGroups: FC<OrganizationGroupsProps> = ({ organization, canSetAdmins }) => {
  const queryClient = useQueryClient();
  const orgId = organization.id;

  const { data: members = [] } = useGetOrganizationUsers(orgId);
  const { currentUser } = useUser();

  // The admins route validates against organization.users alone (the billing owner is never a
  // member row), so the picker must offer only real members or the owner would 400. Mirrors the
  // filter the shared list applies to its assign picker.
  //
  // `orgAclRowConfersMembership`, not a bare userId match: the route requires a row that actually
  // grants membership, so a row with no read/write permission is NOT appointable. Offering one
  // anyway would surface a member in the picker whose save then 400s "not organization members" -
  // an error the user cannot act on, about someone they can see in the member list. Both sides read
  // the same predicate for that reason (#2005).
  const assignableMembers = useMemo(
    () =>
      members.filter(member =>
        (organization.users ?? []).some(row => row.userId === member.id && orgAclRowConfersMembership(row))
      ),
    [members, organization.users]
  );

  // The route refuses a co-owner here, and anyone whose current role the viewer may not change.
  const appointableManagers = useMemo(
    () =>
      assignableMembers.filter(
        member =>
          !(organization.coOwnerUserIds ?? []).includes(member.id) &&
          !!currentUser &&
          canAssignOrgRole(currentUser, organization, member.id, 'manager')
      ),
    [assignableMembers, currentUser, organization]
  );

  const adminsMutation = useMutation({
    mutationFn: (adminUserIds: string[]) => setOrganizationAdmins(orgId, adminUserIds),
    onSuccess: () => {
      // Prefix match - this already covers ['organizations', orgId] and its 'groups' child.
      queryClient.invalidateQueries({ queryKey: ['organizations'] });
      toast.success('Team managers updated');
    },
    onError: error => toast.error(getErrorMessage(error)),
  });

  const publishersMutation = useMutation({
    mutationFn: (publisherUserIds: string[]) => setOrganizationPublishers(orgId, publisherUserIds),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['organizations'] });
      toast.success('Publishers updated');
    },
    onError: () => toast.error("Couldn't update publishers. Try again."),
  });

  // Both cards share ONE save bar: it assumes one form per tab, and two bars would stack and double-guard.
  const admins = useStagedIds(organization.adminUserIds ?? []);
  const publishers = useStagedIds(organization.publisherUserIds ?? []);
  const showsPublishers = canSetAdmins && organization.officialPublishing?.enabled === true;
  const adminsChangeCount = canSetAdmins ? admins.changeCount : 0;
  const publishersChangeCount = showsPublishers ? publishers.changeCount : 0;

  const saveChanges = async () => {
    // Each mutation's onError already toasts; a failed list keeps its edits (they only reset on a
    // persisted change) and must not stop the other list from saving.
    if (adminsChangeCount > 0) {
      await adminsMutation.mutateAsync(admins.selected).catch(() => undefined);
    }
    if (publishersChangeCount > 0) {
      await publishersMutation.mutateAsync(publishers.selected).catch(() => undefined);
    }
  };

  return (
    <Stack spacing={3} data-testid="org-groups-section">
      {canSetAdmins && (
        <OrgAdminsEditor
          members={members}
          assignableMembers={appointableManagers}
          selected={admins.selected}
          onSelectedChange={admins.setSelected}
        />
      )}

      {showsPublishers && (
        <OrgPublishersEditor
          organization={organization}
          members={members}
          assignableMembers={assignableMembers}
          viewerIsOwner={currentUser?.id === organization.userId}
          selected={publishers.selected}
          onSelectedChange={publishers.setSelected}
        />
      )}

      {canSetAdmins && (
        <OrgFormSaveBar
          count={adminsChangeCount + publishersChangeCount}
          pending={adminsMutation.isPending || publishersMutation.isPending}
          onSave={saveChanges}
          onDiscard={() => {
            admins.discard();
            publishers.discard();
          }}
        />
      )}

      {canManageOrgGroups(currentUser, organization) && <OrganizationGroupsList organization={organization} />}
    </Stack>
  );
};

/** Add/remove org managers (stored as `adminUserIds`). */
const OrgAdminsEditor: FC<{
  /** The whole org roster - resolves the CURRENT appointments to chips, eligible or not. */
  members: IUserDocument[];
  /** The subset that may be newly appointed (see `orgAclRowConfersMembership` at the call site). */
  assignableMembers: IUserDocument[];
  selected: string[];
  onSelectedChange: (ids: string[]) => void;
}> = ({ members, assignableMembers, selected, onSelectedChange }) => {
  // Eligibility narrows the OPTIONS only; the chips resolve against the full roster. Narrowing both
  // would turn a display filter into a write: an admin appointed before the eligibility rule existed
  // stays in `selected` but renders no chip, so the next unrelated edit rebuilds `selected` from the
  // visible chips and the full-replace PUT silently revokes them (#2005). Appending them to the
  // options as well keeps removal an explicit act and keeps MUI's value/option identity matching.
  const selectedMembers = members.filter(member => selected.includes(member.id));
  const options = [
    ...assignableMembers,
    ...selectedMembers.filter(member => !assignableMembers.some(assignable => assignable.id === member.id)),
  ];

  return (
    <Card variant="outlined" sx={{ p: 2 }} data-testid="org-admins-card">
      <Stack spacing={1.5}>
        <Typography level="title-md">Team Managers</Typography>
        <FormControl>
          <FormLabel>Managers</FormLabel>
          <Autocomplete
            multiple
            options={options}
            value={selectedMembers}
            getOptionLabel={member => member.name || member.email || member.id}
            isOptionEqualToValue={(option, value) => option.id === value.id}
            onChange={(_event, value) => onSelectedChange(value.map(member => member.id))}
            placeholder={selectedMembers.length ? '' : 'Add managers'}
            data-testid="org-admins-input"
          />
          <FormHelperText>
            Managers manage members, groups, team policies, API keys and team content (including GitHub and Drive
            sources for team data lakes), and can view usage and the audit trail. Billing stays with the owner,
            co-owners and billing managers, and integrations and their secrets with the owner and co-owners. Adding a
            billing manager or someone with a custom role here makes them a manager instead.
          </FormHelperText>
        </FormControl>
      </Stack>
    </Card>
  );
};

export default OrganizationGroups;
