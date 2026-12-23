import React from 'react';
import {
  Box,
  Button,
  Chip,
  DialogActions,
  DialogContent,
  DialogTitle,
  Modal,
  ModalDialog,
  Skeleton,
  Typography,
  useTheme,
} from '@mui/joy';
import { toast } from 'sonner';
import {
  ORG_ARTIFACT_EVERYONE_ROLES,
  ORG_ARTIFACT_ROLES,
  type OrgArtifactAccessChange,
  type OrgArtifactSummary,
} from '@bike4mind/common';
import { useOrgArtifactAccess, useOrgArtifactMutations } from '@client/app/hooks/data/orgArtifacts';
import { initialsOf } from '@client/app/hooks/useCollaborator';
import { collaboratorColor } from '@client/app/utils/collaboratorColor';
import CollaboratorAvatar from '@client/app/components/Session/CollaboratorAvatar';
import { apiErrorMessage } from '@client/app/components/artifacts/library/ArtifactManageAccessModal';
import { OrgArtifactRoleSelect } from './OrgArtifactRoleSelect';

export type OrgArtifactAccessDialogProps = { artifact: OrgArtifactSummary; onClose: () => void };

/** Who can open an organization's copy. Each choice is saved as it is made. */
export function OrgArtifactAccessDialog({ artifact, onClose }: OrgArtifactAccessDialogProps) {
  const mode = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const { data: access, error, refetch } = useOrgArtifactAccess(artifact.id);
  const { changeAccess } = useOrgArtifactMutations();
  const { name } = artifact.organization;

  const change = (next: OrgArtifactAccessChange) =>
    changeAccess.mutate(
      { id: artifact.id, change: next },
      { onError: failure => toast.error(apiErrorMessage(failure, 'Could not change access')) }
    );

  return (
    <Modal open onClose={onClose}>
      <ModalDialog size="sm" sx={{ width: '28rem', maxWidth: '100%' }} data-testid="org-artifact-access-dialog">
        <DialogTitle>Who can open this</DialogTitle>
        <Typography level="body-sm">Only people in {name}. Leaving the organization removes access.</Typography>
        <DialogContent>
          {!access && !error && (
            <Box data-testid="org-artifact-access-loading">
              {[0, 1, 2].map(row => (
                <Skeleton key={row} variant="rectangular" height="2.25rem" sx={{ my: 1, borderRadius: 'sm' }} />
              ))}
            </Box>
          )}
          {!access && Boolean(error) && <LoadError onRetry={() => void refetch()} />}
          {access && (
            <Row label={`Everyone in ${name}`}>
              <OrgArtifactRoleSelect
                value={access.everyoneRole}
                roles={ORG_ARTIFACT_EVERYONE_ROLES}
                onChange={role => change({ target: 'everyone', role })}
                disabled={changeAccess.isPending}
                aria-label={`Everyone in ${name}`}
                data-testid="org-artifact-access-everyone-select"
              />
            </Row>
          )}
          {access?.members.map(member => (
            <Row
              key={member.id}
              label={member.name}
              avatar={
                <CollaboratorAvatar
                  size={28}
                  person={{
                    initials: initialsOf(member.name),
                    photoUrl: undefined,
                    color: collaboratorColor(member.id, mode),
                  }}
                />
              }
            >
              {member.alwaysManages ? (
                <Chip size="sm" variant="soft" color="neutral" data-testid={`org-artifact-access-always-${member.id}`}>
                  Always can manage
                </Chip>
              ) : (
                <OrgArtifactRoleSelect
                  value={member.role}
                  roles={ORG_ARTIFACT_ROLES}
                  onChange={role => change({ target: 'member', userId: member.id, role })}
                  disabled={changeAccess.isPending}
                  aria-label={`Access for ${member.name}`}
                  data-testid={`org-artifact-access-member-${member.id}`}
                />
              )}
            </Row>
          ))}
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose} data-testid="org-artifact-access-done-btn">
            Done
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

function LoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1 }} data-testid="org-artifact-access-error">
      <Typography level="body-sm">Couldn&apos;t load this.</Typography>
      <Button size="sm" variant="plain" onClick={onRetry}>
        Try again
      </Button>
    </Box>
  );
}

function Row({ label, avatar, children }: { label: string; avatar?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1.25,
        py: 1,
        borderBottom: '1px solid',
        borderColor: 'divider',
        '&:last-child': { borderBottom: 0 },
      }}
    >
      {avatar}
      <Typography level="body-sm" noWrap sx={{ color: 'text.primary', flex: 1, minWidth: 0 }}>
        {label}
      </Typography>
      {children}
    </Box>
  );
}
