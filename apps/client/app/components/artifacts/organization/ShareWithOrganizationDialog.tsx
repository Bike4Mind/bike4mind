import React, { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Alert,
  Box,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  Modal,
  ModalDialog,
  Option,
  Select,
  Typography,
} from '@mui/joy';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import { toast } from 'sonner';
import { ORG_ARTIFACT_EVERYONE_ROLES, type OrgArtifactEveryoneRole, type OrgArtifactNotes } from '@bike4mind/common';
import { useOrgArtifactMutations, useOrgArtifactPreview } from '@client/app/hooks/data/orgArtifacts';
import { apiErrorMessage } from '@client/app/components/artifacts/library/ArtifactManageAccessModal';
import { OrgArtifactPreviewModal } from './OrgArtifactPreviewModal';
import { OrgArtifactRoleSelect } from './OrgArtifactRoleSelect';

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What the copy leaves out, in words; nothing when everything is included. */
export function describeNotes({
  interactive,
  missingImages,
  missingStyles,
  oversizedStyles,
}: OrgArtifactNotes): string[] {
  const missing = [
    ...(missingImages > 0 ? [plural(missingImages, 'image', 'images')] : []),
    ...(missingStyles > 0 ? [plural(missingStyles, 'font or style', 'fonts or styles')] : []),
  ];
  return [
    ...(interactive ? ["Interactive parts won't work in the copy."] : []),
    ...(missing.length > 0 ? [`${missing.join(' and ')} from other sites won't be included.`] : []),
    ...(oversizedStyles > 0 ? ['Some styling was too large to include, so the page may look different.'] : []),
  ];
}

export type ShareWithOrganizationDialogProps = {
  artifact: { id: string; title: string; version: number };
  /** The organizations the caller can share with; at least one. */
  organizations: { id: string; name: string }[];
  onClose: () => void;
};

/** Gives an organization its own copy of one of the caller's artifacts. */
export function ShareWithOrganizationDialog({ artifact, organizations, onClose }: ShareWithOrganizationDialogProps) {
  const navigate = useNavigate();
  const [organizationId, setOrganizationId] = useState(organizations[0]?.id ?? '');
  const [everyoneRole, setEveryoneRole] = useState<OrgArtifactEveryoneRole | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const { share } = useOrgArtifactMutations();
  const source = { artifactId: artifact.id, version: artifact.version, organizationId };
  const preview = useOrgArtifactPreview(organizationId ? source : null);
  const organizationName = organizations.find(({ id }) => id === organizationId)?.name ?? '';

  const onShare = () =>
    share.mutate(
      { ...source, everyoneRole },
      {
        onSuccess: ({ id }) => {
          toast.success(`Shared with ${organizationName}`, {
            action: {
              label: 'Open',
              onClick: () => void navigate({ to: '/org-artifacts/$id', params: { id } }),
            },
          });
          onClose();
        },
        onError: error => toast.error(apiErrorMessage(error, 'Could not share this artifact')),
      }
    );

  return (
    <>
      <Modal open onClose={share.isPending ? undefined : onClose}>
        <ModalDialog size="sm" sx={{ width: '26rem', maxWidth: '100%' }} data-testid="org-artifact-share-dialog">
          <DialogTitle>Share with organization</DialogTitle>
          <DialogContent>
            <Typography level="body-sm">{organizationName} gets its own copy. Yours doesn&apos;t change.</Typography>
            <DialogRow label="Organization">
              <Select
                size="sm"
                value={organizationId}
                onChange={(event, value) => event && value && setOrganizationId(value)}
                sx={{ minWidth: '8.5rem', maxWidth: '14rem' }}
                slotProps={{
                  button: { 'aria-label': 'Organization', 'data-testid': 'org-artifact-share-org-select' } as Record<
                    string,
                    unknown
                  >,
                }}
              >
                {organizations.map(({ id, name }) => (
                  <Option key={id} value={id}>
                    {name}
                  </Option>
                ))}
              </Select>
            </DialogRow>
            <DialogRow label={`Everyone in ${organizationName}`}>
              <OrgArtifactRoleSelect
                value={everyoneRole}
                roles={ORG_ARTIFACT_EVERYONE_ROLES}
                onChange={setEveryoneRole}
                aria-label={`Everyone in ${organizationName}`}
                data-testid="org-artifact-share-everyone-select"
              />
            </DialogRow>
            {preview.error && (
              <Alert color="danger" size="sm" sx={{ mt: 1.5 }} data-testid="org-artifact-share-error">
                {apiErrorMessage(preview.error, 'Could not prepare the copy')}
              </Alert>
            )}
            {preview.data && (
              <Box sx={{ mt: 1.5, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                {describeNotes(preview.data.notes).map(note => (
                  <Typography
                    key={note}
                    level="body-sm"
                    startDecorator={<InfoOutlinedIcon fontSize="small" />}
                    data-testid="org-artifact-share-note"
                  >
                    {note}
                  </Typography>
                ))}
              </Box>
            )}
          </DialogContent>
          <DialogActions>
            <Button
              loading={share.isPending}
              disabled={!preview.data}
              onClick={onShare}
              data-testid="org-artifact-share-confirm-btn"
            >
              Share
            </Button>
            <Button
              variant="outlined"
              color="neutral"
              loading={preview.isFetching}
              disabled={!preview.data}
              onClick={() => setIsPreviewing(true)}
              data-testid="org-artifact-share-preview-btn"
            >
              Preview
            </Button>
            <Button variant="plain" color="neutral" onClick={onClose} disabled={share.isPending}>
              Cancel
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
      <OrgArtifactPreviewModal
        title={artifact.title}
        document={isPreviewing && preview.data ? preview.data.document : null}
        onClose={() => setIsPreviewing(false)}
      />
    </>
  );
}

function DialogRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 2,
        py: 1.25,
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
    >
      <Typography level="body-sm" sx={{ color: 'text.primary', minWidth: 0, overflowWrap: 'anywhere' }}>
        {label}
      </Typography>
      {children}
    </Box>
  );
}
