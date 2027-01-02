import React, { useMemo, useState } from 'react';
import { Autocomplete, FormControl, FormLabel, Typography } from '@mui/joy';
import { toast } from 'sonner';
import {
  organizationMemberRole,
  organizationSeatUsage,
  organizationSeatsFullMessage,
  type IOrganizationDocument,
  type OrganizationMemberRole,
} from '@bike4mind/common';
import { useSearchOrganizations } from '@client/app/hooks/data/organizations';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import {
  ActionDialog,
  ADMIN_REASON_PRESETS,
  ChangePreview,
  ErrorState,
  SegmentedControl,
  undoAdminReason,
  useUndoToast,
} from '../../../shared';
import { useAdminUserOrgMembership, type OrgMemberRoleChoice } from './useAdminUserOrgMembership';
import {
  ORGANIZATION_ROLE_LABELS,
  displayName,
  organizationRoleLabel,
  type AdminUserProfile,
} from '../userProfileModel';

/** The slice of an organization the membership dialogs read. */
export type MembershipOrg = Pick<
  IOrganizationDocument,
  | 'id'
  | 'name'
  | 'userId'
  | 'users'
  | 'coOwnerUserIds'
  | 'adminUserIds'
  | 'billingManagerUserIds'
  | 'customRoles'
  | 'seats'
>;

type DialogProps = { user: AdminUserProfile; onClose: () => void; onAudit?: () => void };

export const seatBlockedReason = (org: MembershipOrg): string | null => {
  const { seats, full } = organizationSeatUsage(org);
  return full ? organizationSeatsFullMessage(org.name, seats) : null;
};

/** Personal orgs are left out: they belong to one person and take no members. */
export const AddToOrganizationDialog: React.FC<DialogProps & { memberOrgIds: readonly string[] }> = ({
  user,
  memberOrgIds,
  onClose,
  onAudit,
}) => {
  const membership = useAdminUserOrgMembership(user.id);
  const showUndo = useUndoToast();
  const { debouncedValue: search, setValue: setSearch } = useDebounceValue('', 400);
  const results = useSearchOrganizations({
    page: 1,
    limit: 20,
    search,
    filters: { personal: false },
    orderBy: { by: 'name', direction: 'asc' },
  });
  const [picked, setPicked] = useState<MembershipOrg | null>(null);
  const options = useMemo(
    () => (results.data?.data ?? []).filter(org => !memberOrgIds.includes(org.id)),
    [results.data, memberOrgIds]
  );
  const usage = picked && organizationSeatUsage(picked);

  const handleConfirm = async (reason: string) => {
    if (!picked) return;
    await membership.add(picked.id, reason);
    onClose();
    showUndo({
      message: `Added to ${picked.name}`,
      onUndo: () => membership.remove(picked.id, undoAdminReason(reason)),
      onViewAudit: onAudit,
    });
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Add to organization"
      description={`${displayName(user)} joins as a member and can see what the organization shares with its members.`}
      reasonPresets={ADMIN_REASON_PRESETS.orgMembership}
      confirmLabel={picked ? `Add to ${picked.name}` : 'Add to organization'}
      blockedReason={picked ? seatBlockedReason(picked) : 'Pick an organization.'}
      onConfirm={handleConfirm}
      data-testid="org-add-dialog"
    >
      {results.isError && (
        <ErrorState
          message="Organizations could not be loaded."
          onRetry={() => void results.refetch()}
          retrying={results.isFetching}
        />
      )}
      <FormControl required>
        <FormLabel>Organization</FormLabel>
        <Autocomplete<MembershipOrg>
          autoFocus
          placeholder="Search organizations"
          loading={results.isLoading}
          options={options}
          value={picked}
          onChange={(_event, org) => setPicked(org)}
          onInputChange={(_event, input, reason) => {
            // Selecting writes the label back with reason 'reset'; that is not a new search.
            if (reason !== 'reset') setSearch(input ?? '');
          }}
          filterOptions={items => items}
          isOptionEqualToValue={(option, value) => option.id === value.id}
          getOptionLabel={org => org.name}
          slotProps={{ input: { 'data-testid': 'org-add-dialog-org-input' } }}
          data-testid="org-add-dialog-org"
        />
      </FormControl>
      {usage && (
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid="org-add-dialog-seats">
          {`${usage.used} of ${usage.seats} paid seats used`}
        </Typography>
      )}
    </ActionDialog>
  );
};

const ROLE_CHOICES: readonly { value: OrgMemberRoleChoice; label: string }[] = (
  ['member', 'manager', 'billingManager', 'coOwner'] as const
).map(value => ({ value, label: ORGANIZATION_ROLE_LABELS[value] }));

/** Managers administer the org's roster and groups, billing managers its billing; the owner's role is fixed. */
export const ChangeOrgRoleDialog: React.FC<DialogProps & { org: MembershipOrg }> = ({
  user,
  org,
  onClose,
  onAudit,
}) => {
  const membership = useAdminUserOrgMembership(user.id);
  const showUndo = useUndoToast();
  const current: OrganizationMemberRole | null = organizationMemberRole(org, user.id);
  const [next, setNext] = useState<OrgMemberRoleChoice>(
    current === null || current === 'owner' || current === 'custom' ? 'member' : current
  );

  const handleConfirm = async (reason: string) => {
    if (current === null || current === 'owner') return;
    await membership.setRole(org.id, next, reason);
    onClose();
    // This route assigns built-in roles only, so it cannot put a custom role back.
    if (current === 'custom') {
      toast.success(`${ORGANIZATION_ROLE_LABELS[next]} of ${org.name}`);
      return;
    }
    showUndo({
      message: `${ORGANIZATION_ROLE_LABELS[next]} of ${org.name}`,
      onUndo: () => membership.setRole(org.id, current, undoAdminReason(reason)),
      onViewAudit: onAudit,
    });
  };

  const blockedReason =
    current === 'owner'
      ? `${displayName(user)} owns ${org.name}. The owner's role can't be changed.`
      : !current
        ? `${displayName(user)} is no longer in ${org.name}.`
        : next === current
          ? 'Pick a different role.'
          : null;

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Change organization role"
      description={`Managers of ${org.name} can add and remove its members and manage its groups. Billing managers handle its billing and usage. Co-owners can do everything except transfer or delete it.`}
      reasonPresets={ADMIN_REASON_PRESETS.orgRoleChange}
      confirmLabel={`Make ${ORGANIZATION_ROLE_LABELS[next]}`}
      blockedReason={blockedReason}
      onConfirm={handleConfirm}
      data-testid="org-role-dialog"
    >
      <SegmentedControl
        options={ROLE_CHOICES}
        value={next}
        onChange={setNext}
        aria-label="Organization role"
        data-testid="org-role-dialog-role"
      />
      <ChangePreview
        before={current ? organizationRoleLabel(org, user.id) : '-'}
        after={ORGANIZATION_ROLE_LABELS[next]}
        data-testid="org-role-dialog-preview"
      />
    </ActionDialog>
  );
};

/**
 * No undo: removal lapses the member's grants on the org's data lakes and its groups, which adding
 * them back does not restore.
 */
export const RemoveFromOrganizationDialog: React.FC<DialogProps & { org: MembershipOrg; isActive: boolean }> = ({
  user,
  org,
  isActive,
  onClose,
}) => {
  const membership = useAdminUserOrgMembership(user.id);
  const name = displayName(user);
  const role = organizationMemberRole(org, user.id);

  const handleConfirm = async (reason: string) => {
    await membership.remove(org.id, reason);
    onClose();
    toast.success(`${name} was removed from ${org.name}.`);
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Remove from organization"
      description={[
        `${name} loses access to the data lakes and groups of ${org.name}.`,
        role === 'coOwner' && 'Their co-owner rights are removed.',
        role === 'manager' && 'Their manager rights are removed.',
        role === 'billingManager' && 'Their billing manager rights are removed.',
        role === 'custom' && `Their ${organizationRoleLabel(org, user.id)} role is removed.`,
        isActive && 'It is their home org, so that is cleared too.',
        'Adding them back does not restore what was shared with them.',
      ]
        .filter(Boolean)
        .join(' ')}
      reasonPresets={ADMIN_REASON_PRESETS.orgMembership}
      confirmLabel={`Remove from ${org.name}`}
      tone="danger"
      blockedReason={
        role === 'owner'
          ? `${name} owns ${org.name}. Transfer ownership before removing them.`
          : !role
            ? `${name} is no longer in ${org.name}.`
            : null
      }
      onConfirm={handleConfirm}
      data-testid="org-remove-dialog"
    />
  );
};

/**
 * Clears the home org (`user.organizationId`) only: memberships and roles stay. No undo: nothing sets the
 * pointer on request; joining an org, accepting an invite or creating one fills it again while it is empty.
 */
export const ClearHomeOrgDialog: React.FC<DialogProps & { orgName: string | null }> = ({ user, orgName, onClose }) => {
  const membership = useAdminUserOrgMembership(user.id);
  const name = displayName(user);
  const org = orgName ?? 'their home org';

  const handleConfirm = async (reason: string) => {
    await membership.clearHomeOrg(reason);
    onClose();
    toast.success(`Cleared the home org of ${name}.`);
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="Clear home org"
      description={[
        `Requests from ${name} that don't name an account, such as API keys and the CLI, are billed to their personal balance instead of ${org}.`,
        "Access that keys off the home org, such as the org's artifacts and data-lake context, is dropped too.",
        'Their memberships and roles are not changed.',
      ].join(' ')}
      reasonPresets={ADMIN_REASON_PRESETS.homeOrgClear}
      confirmLabel="Clear home org"
      onConfirm={handleConfirm}
      data-testid="org-clear-home-dialog"
    />
  );
};
