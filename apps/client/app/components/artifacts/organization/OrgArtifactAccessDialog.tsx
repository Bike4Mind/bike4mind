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
import {
  ORG_ARTIFACT_EVERYONE_ROLES,
  ORG_ARTIFACT_ROLES,
  type OrgArtifactAccessChange,
  type OrgArtifactRole,
  type OrgArtifactSummary,
} from '@bike4mind/common';
import { useOrgArtifactAccess, useOrgArtifactMutations } from '@client/app/hooks/data/orgArtifacts';
import { initialsOf } from '@client/app/hooks/useCollaborator';
import { collaboratorColor } from '@client/app/utils/collaboratorColor';
import CollaboratorAvatar from '@client/app/components/Session/CollaboratorAvatar';
import { LoadError } from './LoadError';
import { OrgArtifactRoleSelect } from './OrgArtifactRoleSelect';

export type OrgArtifactAccessDialogProps = {
  artifact: OrgArtifactSummary;
  /** While off, access can only be lowered. */
  isSharingOn: boolean;
  onClose: () => void;
};

const upTo = <Role extends OrgArtifactRole>(roles: readonly Role[], current: Role | null): readonly Role[] =>
  roles.slice(0, current ? roles.indexOf(current) + 1 : 0);

/** Who can open an organization's copy. Each choice is saved as it is made. */
export function OrgArtifactAccessDialog({ artifact, isSharingOn, onClose }: OrgArtifactAccessDialogProps) {
  const mode = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const { data: access, error, refetch } = useOrgArtifactAccess(artifact.id);
  const { changeAccess } = useOrgArtifactMutations();
  const { name } = artifact.organization;

  const change = (next: OrgArtifactAccessChange) => changeAccess.mutate({ id: artifact.id, change: next });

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
                roles={
                  isSharingOn ? ORG_ARTIFACT_EVERYONE_ROLES : upTo(ORG_ARTIFACT_EVERYONE_ROLES, access.everyoneRole)
                }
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
                  roles={isSharingOn ? ORG_ARTIFACT_ROLES : upTo(ORG_ARTIFACT_ROLES, member.role)}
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
