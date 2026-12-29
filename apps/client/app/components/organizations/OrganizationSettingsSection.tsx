import { FC, useState, useMemo } from 'react';
import { Card, Typography, Box, Button, Stack, Textarea, FormControl, FormLabel, FormHelperText } from '@mui/joy';
import {
  IOrganizationDocument,
  orgAclRowConfersMembership,
  orgMemberHasPermission,
  organizationMemberRole,
  type OrganizationMemberRole,
  WithId,
} from '@bike4mind/common';
import { useTransferOrganizationOwnership, useUpdateOrganization } from '@client/app/hooks/data/organizations';
import { useGetOrganizationUsers } from '@client/app/hooks/data/user';
import { useUser } from '@client/app/contexts/UserContext';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import TransferOwnershipModal, { TransferCandidate } from './TransferOwnershipModal';
import OrganizationExportSection from './OrganizationExportSection';
import OrgFormSaveBar from './OrgFormSaveBar';
import DeleteOrganizationDialog from './DeleteOrganizationDialog';
import OrganizationGeneralSection from './OrganizationGeneralSection';
import { canManageOrgSettings, canViewOrgBilling } from '@client/app/routes/organizations/orgTabAccess';
import { OrganizationSharingSettings } from './OrganizationSharingSettings';
import OwnerOnlyNote from './OwnerOnlyNote';

/** The roles transferOwnership accepts as the next owner. */
const TRANSFERABLE_ROLES: readonly (OrganizationMemberRole | null)[] = ['coOwner', 'manager'];

const MAX_SYSTEM_PROMPT_LENGTH = 10000; // ~2500 tokens

const OrganizationSettingsSection: FC<{ organization: WithId<IOrganizationDocument> }> = ({ organization }) => {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const updateOrganization = useUpdateOrganization();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { currentUser } = useUser();

  // Mirrors the server gate in organizationService/delete.ts: billing owner or platform admin only.
  // The rest of this tab is open to current managers too, so the Danger Zone needs its own narrower predicate.
  const canDeleteOrg = useMemo(() => {
    if (!currentUser) return false;
    return currentUser.isAdmin === true || currentUser.id === organization.userId;
  }, [currentUser, organization.userId]);

  // The owner tier of organizationService.transferOwnership (a platform admin reaches it only if the
  // Settings tab is open to them); a personal org has no successor.
  const canTransferOwnership = canDeleteOrg && !organization.personal;
  // No platform-admin arm, like the data-export routes.
  const canExportData = !!currentUser && orgMemberHasPermission(organization, currentUser.id, 'exportData');
  const canEditProfile = canManageOrgSettings(currentUser, organization);
  const [transferOpen, setTransferOpen] = useState(false);
  const transferOwnership = useTransferOrganizationOwnership();
  const { data: members, isSuccess: membersLoaded } = useGetOrganizationUsers(
    canTransferOwnership ? organization.id : null
  );
  const transferCandidates = useMemo<TransferCandidate[]>(() => {
    // The same eligibility transferOwnership enforces, so the list never offers a target it refuses.
    const memberRows = new Map((organization.users ?? []).map(row => [String(row.userId), row]));
    return (members ?? [])
      .filter(member => {
        const row = memberRows.get(member.id);
        return (
          TRANSFERABLE_ROLES.includes(organizationMemberRole(organization, member.id)) &&
          !member.isBanned &&
          !!row &&
          orgAclRowConfersMembership(row)
        );
      })
      .map(member => ({ id: member.id, name: member.name, email: member.email }));
  }, [members, organization]);

  const handleTransfer = async (newOwnerId: string) => {
    await transferOwnership.mutateAsync({ organizationId: organization.id, newOwnerId });
    // Settings is not an owner-only tab, but Billing and this zone are; land where the former owner can now leave.
    // The transfer has committed, so an unsaved prompt must not raise a discard dialog that reads as a way back.
    navigate({
      to: '/organizations/$id',
      params: { id: organization.id },
      search: { tab: 'members' },
      replace: true,
      ignoreBlocker: true,
    });
  };

  const savedSystemPrompt = organization.systemPrompt || '';
  const [systemPrompt, setSystemPrompt] = useState(savedSystemPrompt);

  // Reset the form when the stored prompt changes (our own save included). Adjusted during render
  // so the first paint after a refetch already shows it.
  const [syncedPrompt, setSyncedPrompt] = useState(savedSystemPrompt);
  if (syncedPrompt !== savedSystemPrompt) {
    setSyncedPrompt(savedSystemPrompt);
    setSystemPrompt(savedSystemPrompt);
  }

  const hasChanges = systemPrompt !== savedSystemPrompt;

  const handleSaveSystemPrompt = async () => {
    if (!canEditProfile || updateOrganization.isPending) return;
    await updateOrganization.mutateAsync({
      orgId: organization.id,
      data: { systemPrompt },
    });
  };

  const handleOpenBilling = () => {
    setDeleteOpen(false);
    navigate({ to: '/organizations/$id', params: { id: organization.id }, search: { tab: 'billing' }, replace: true });
  };

  const handleDeleted = () => {
    setDeleteOpen(false);
    // The actual dialog invokes this only after the deletion mutation succeeds.
    navigate({ to: '/organizations', replace: true, ignoreBlocker: true });
  };

  return (
    <Stack spacing={3} className="organization-settings-container">
      {canEditProfile && (
        <>
          <OrganizationGeneralSection organization={organization} canEditProfile={canEditProfile} />
          <OrganizationSharingSettings organization={organization} />
          {/* Team System Prompt */}
          <Card variant="outlined">
            <Typography level="title-sm" sx={{ p: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
              Team System Prompt
            </Typography>
            <Stack spacing={2} sx={{ p: 2 }}>
              <FormControl disabled={!canEditProfile || updateOrganization.isPending}>
                <FormLabel>Team-wide AI Context</FormLabel>
                <Textarea
                  value={systemPrompt}
                  disabled={!canEditProfile || updateOrganization.isPending}
                  onChange={e => setSystemPrompt(e.target.value)}
                  placeholder="Enter custom context that will be included in all AI conversations for team members. For example: 'Our company specializes in lunar space elevators, not Earth-based ones. Always focus on lunar applications when discussing space elevator technology.'"
                  minRows={4}
                  maxRows={12}
                  slotProps={{
                    textarea: {
                      maxLength: MAX_SYSTEM_PROMPT_LENGTH,
                      'data-testid': 'organization-settings-system-prompt-input',
                    },
                  }}
                  sx={{
                    minHeight: '120px',
                  }}
                />
                <FormHelperText>
                  {systemPrompt.length.toLocaleString()} / {MAX_SYSTEM_PROMPT_LENGTH.toLocaleString()} characters (~
                  {Math.round(systemPrompt.length / 4).toLocaleString()} tokens)
                </FormHelperText>
              </FormControl>
              <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                This prompt is automatically injected into every AI conversation for all team members. Use it to provide
                domain-specific context, correct model biases, or establish organizational guidelines.
              </Typography>
            </Stack>
          </Card>
        </>
      )}

      {/* Danger Zone */}
      {canExportData && <OrganizationExportSection key={organization.id} organizationId={organization.id} />}
      {canDeleteOrg && (
        <Card variant="outlined">
          <Typography level="title-sm" sx={{ p: 2, borderBottom: '1px solid', borderColor: 'divider' }}>
            Danger Zone
          </Typography>
          <Stack spacing={2} sx={{ p: 2 }} className="organization-settings-card-content">
            {canTransferOwnership && (
              <Stack spacing={1} alignItems="flex-start">
                <Typography level="body-sm">
                  Hand this team, including its billing, to a co-owner or manager. You stay on as a member and can then
                  leave.
                </Typography>
                <Button
                  color="danger"
                  variant="outlined"
                  onClick={() => setTransferOpen(true)}
                  disabled={transferCandidates.length === 0}
                  data-testid="organization-settings-transfer-btn"
                >
                  Transfer Ownership
                </Button>
                {membersLoaded && transferCandidates.length === 0 && (
                  <Typography
                    level="body-xs"
                    sx={{ color: 'text.tertiary' }}
                    data-testid="organization-settings-transfer-hint"
                  >
                    Make someone a co-owner or manager from the Members tab first.
                  </Typography>
                )}
              </Stack>
            )}
            <Box>
              <Button
                color="danger"
                variant="outlined"
                onClick={() => setDeleteOpen(true)}
                className="organization-settings-delete-button"
                data-testid="organization-settings-delete-btn"
              >
                Delete Team
              </Button>
            </Box>
          </Stack>
        </Card>
      )}
      {!canDeleteOrg && (
        <OwnerOnlyNote testId="organization-settings-owner-only">
          {t(`organization.access_notice.${canExportData ? 'settings_locked_transfer' : 'settings_locked'}`)}
        </OwnerOnlyNote>
      )}
      <OrgFormSaveBar
        count={hasChanges ? 1 : 0}
        pending={updateOrganization.isPending}
        // The mutation's onError already toasts; catching only stops an unhandled rejection.
        onSave={() => handleSaveSystemPrompt().catch(() => undefined)}
        onDiscard={() => setSystemPrompt(savedSystemPrompt)}
      />
      {canDeleteOrg && (
        <DeleteOrganizationDialog
          open={deleteOpen}
          organization={organization}
          canOpenBilling={canViewOrgBilling(currentUser, organization)}
          onClose={() => setDeleteOpen(false)}
          onOpenBilling={handleOpenBilling}
          onDeleted={handleDeleted}
        />
      )}
      {canTransferOwnership && (
        <TransferOwnershipModal
          open={transferOpen}
          organizationName={organization.name}
          candidates={transferCandidates}
          transferring={transferOwnership.isPending}
          onClose={() => setTransferOpen(false)}
          onTransfer={handleTransfer}
        />
      )}
    </Stack>
  );
};

export default OrganizationSettingsSection;
