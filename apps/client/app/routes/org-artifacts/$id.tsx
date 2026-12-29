import React, { useState } from 'react';
import { createLink, useNavigate, useParams } from '@tanstack/react-router';
import {
  Box,
  Button,
  Dropdown,
  IconButton,
  ListDivider,
  ListItemDecorator,
  Menu,
  MenuButton,
  MenuItem,
  Skeleton,
  Tooltip,
  Typography,
} from '@mui/joy';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import GroupsOutlinedIcon from '@mui/icons-material/GroupsOutlined';
import HistoryIcon from '@mui/icons-material/History';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import RefreshIcon from '@mui/icons-material/Refresh';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { toast } from 'sonner';
import type { OrgArtifactReadResponse } from '@bike4mind/common';
import { isNotFoundError, useOrgArtifact, useOrgArtifactMutations } from '@client/app/hooks/data/orgArtifacts';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { OrgArtifactAccessDialog } from '@client/app/components/artifacts/organization/OrgArtifactAccessDialog';
import { OrgArtifactConfirmDialog } from '@client/app/components/artifacts/organization/OrgArtifactConfirmDialog';
import { OrgArtifactFrame } from '@client/app/components/artifacts/organization/OrgArtifactFrame';
import { OrgArtifactNotice } from '@client/app/components/artifacts/organization/OrgArtifactNotice';
import { UpdateOrgArtifactDialog } from '@client/app/components/artifacts/organization/UpdateOrgArtifactDialog';

dayjs.extend(relativeTime);

type OpenDialog = 'update' | 'access' | 'delete' | 'deleteVersions' | null;

const LIST_LINK = { to: '/artifacts', search: { show: 'organization' } } as const;

const OrgArtifactPage: React.FC = () => {
  const { id } = useParams({ strict: false }) as { id: string };
  // A new key per copy, so nothing on screen carries over to the next one.
  return <OrgArtifactView key={id} id={id} />;
};

/** An organization's copy of an artifact at `/org-artifacts/$id`: the page itself, under a header with its actions. */
function OrgArtifactView({ id }: { id: string }) {
  const { data, error, refetch, isRefetching } = useOrgArtifact(id);
  // What is on screen. A newer version waits here until the reader asks for it.
  const [shown, setShown] = useState<OrgArtifactReadResponse | null>(null);
  if (data && !shown) setShown(data);
  useDocumentTitle(data?.artifact.title ?? 'Artifact');

  if (isNotFoundError(error)) {
    return shown ? (
      <PageMessage testId="org-artifact-access-lost" title="You no longer have access to this artifact." />
    ) : (
      <PageMessage
        testId="org-artifact-not-found"
        title="Artifact not found"
        detail="It may have been deleted, or you may not have access."
      />
    );
  }
  if (error && !data) {
    return (
      <PageMessage
        testId="org-artifact-error"
        title="Couldn't load this."
        action={
          <Button loading={isRefetching} onClick={() => void refetch()} data-testid="org-artifact-retry-btn">
            Try again
          </Button>
        }
      />
    );
  }
  if (!data || !shown) return <PageSkeleton />;

  const showLatest = async () => {
    const latest = await refetch();
    // After a failure the query still holds the old version.
    if (!latest.isSuccess) {
      toast.error("Couldn't load the latest version. Try again.");
      return false;
    }
    setShown(latest.data);
    return true;
  };
  return <OrgArtifactContent latest={data} shown={shown} showLatest={showLatest} />;
}

function OrgArtifactContent({
  latest,
  shown,
  showLatest,
}: {
  latest: OrgArtifactReadResponse;
  shown: OrgArtifactReadResponse;
  /** Whether it is on screen now. */
  showLatest: () => Promise<boolean>;
}) {
  const { artifact, isSharingOn } = latest;
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const [updatedVersion, setUpdatedVersion] = useState<number | null>(null);
  const { undo, remove, restore, deleteEarlierVersions } = useOrgArtifactMutations();
  const closeDialog = () => setDialog(null);

  // Managers can still open a deleted copy, but only to restore it.
  const isDeleted = artifact.deletedAt !== null;
  const canManage = !isDeleted && artifact.role === 'manage';
  const canUpdate = !isDeleted && isSharingOn && artifact.role !== 'view';
  // Hiding a dialog is not closing it: one left open would be back on screen after Restore.
  if (isDeleted && dialog !== null) setDialog(null);
  const updatedByName = artifact.updatedBy?.name ?? 'someone';
  const hasNewerVersion = latest.version !== shown.version;

  const onUpdated = async (version: number) => {
    closeDialog();
    if (await showLatest()) setUpdatedVersion(version);
  };
  const onUndo = (version: number) =>
    undo.mutate(
      { id: artifact.id, version },
      {
        onSuccess: () => void showLatest(),
        onSettled: () => setUpdatedVersion(null),
      }
    );
  // Runs from the toast after this page is gone, when callbacks given to mutate() no longer run.
  const onRestore = async () => {
    try {
      await restore.mutateAsync(artifact.id);
    } catch {
      return; // The mutation has already said why.
    }
    void navigate({ to: '/org-artifacts/$id', params: { id: artifact.id } });
  };
  const onDelete = () =>
    remove.mutate(artifact.id, {
      onSuccess: () => {
        toast.success('Deleted', { action: { label: 'Undo', onClick: () => void onRestore() } });
        void navigate(LIST_LINK);
      },
    });
  const onDeleteVersions = () =>
    deleteEarlierVersions.mutate(artifact.id, {
      onSuccess: () => {
        toast.success('Earlier versions deleted');
        setUpdatedVersion(null);
        closeDialog();
      },
    });

  const renderNotice = () => {
    if (isDeleted) {
      return (
        <OrgArtifactNotice
          data-testid="org-artifact-deleted-notice"
          title={`Deleted ${dayjs(artifact.deletedAt).fromNow()}`}
          detail="Only people who can manage this can open it. You can restore it for 30 days after it was deleted."
          action={
            <Button
              size="sm"
              variant="outlined"
              loading={restore.isPending}
              onClick={() =>
                restore.mutate(artifact.id, { onSuccess: () => toast.success(`Restored "${artifact.title}"`) })
              }
              data-testid="org-artifact-restore-btn"
            >
              Restore
            </Button>
          }
        />
      );
    }
    if (hasNewerVersion) {
      return (
        <OrgArtifactNotice
          data-testid="org-artifact-newer-notice"
          title={`Updated by ${updatedByName}`}
          action={
            <Button
              size="sm"
              variant="outlined"
              onClick={() => {
                setUpdatedVersion(null);
                void showLatest();
              }}
              data-testid="org-artifact-show-latest-btn"
            >
              Show
            </Button>
          }
        />
      );
    }
    if (updatedVersion === null) return null;
    return (
      <OrgArtifactNotice
        data-testid="org-artifact-updated-notice"
        title="Updated"
        detail="Everyone with access sees this version."
        action={
          <Button
            size="sm"
            variant="outlined"
            loading={undo.isPending}
            onClick={() => onUndo(updatedVersion)}
            data-testid="org-artifact-undo-btn"
          >
            Undo
          </Button>
        }
      />
    );
  };

  return (
    <Box
      sx={{ display: 'flex', flexDirection: 'column', height: '100%', minWidth: 0, bgcolor: 'background.body' }}
      data-testid="org-artifact-page"
    >
      <Box
        component="header"
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          px: { xs: 1, sm: 2 },
          py: 1,
          borderBottom: '1px solid',
          borderColor: 'divider',
          bgcolor: 'background.surface',
        }}
      >
        <BackButton />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography level="title-md" component="h1" noWrap data-testid="org-artifact-title">
            {artifact.title}
          </Typography>
          <Typography level="body-xs" noWrap data-testid="org-artifact-subtitle">
            {artifact.organization.name} - Updated {dayjs(shown.artifact.updatedAt).fromNow()}
          </Typography>
        </Box>
        {!isMobile && canUpdate && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            startDecorator={<RefreshIcon />}
            onClick={() => setDialog('update')}
            data-testid="org-artifact-update-btn"
          >
            Update
          </Button>
        )}
        {!isMobile && canManage && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            startDecorator={<GroupsOutlinedIcon />}
            onClick={() => setDialog('access')}
            data-testid="org-artifact-access-btn"
          >
            Access
          </Button>
        )}
        {(canManage || (isMobile && canUpdate)) && (
          <Dropdown>
            <Tooltip title="More actions" size="sm">
              <MenuButton
                slots={{ root: IconButton }}
                slotProps={{
                  root: {
                    size: 'sm',
                    variant: 'outlined',
                    color: 'neutral',
                    'aria-label': 'More actions',
                    'data-testid': 'org-artifact-more-btn',
                  } as Record<string, unknown>,
                }}
              >
                <MoreHorizIcon />
              </MenuButton>
            </Tooltip>
            <Menu placement="bottom-end" size="sm" sx={{ minWidth: '14rem' }}>
              {isMobile && canUpdate && (
                <MenuItem onClick={() => setDialog('update')} data-testid="org-artifact-menu-update">
                  <ListItemDecorator>
                    <RefreshIcon />
                  </ListItemDecorator>
                  Update
                </MenuItem>
              )}
              {isMobile && canManage && (
                <MenuItem onClick={() => setDialog('access')} data-testid="org-artifact-menu-access">
                  <ListItemDecorator>
                    <GroupsOutlinedIcon />
                  </ListItemDecorator>
                  Access
                </MenuItem>
              )}
              {isMobile && canManage && <ListDivider />}
              {canManage && (
                <MenuItem onClick={() => setDialog('deleteVersions')} data-testid="org-artifact-menu-delete-versions">
                  <ListItemDecorator>
                    <HistoryIcon />
                  </ListItemDecorator>
                  Delete earlier versions
                </MenuItem>
              )}
              {canManage && (
                <MenuItem color="danger" onClick={() => setDialog('delete')} data-testid="org-artifact-menu-delete">
                  <ListItemDecorator sx={{ color: 'inherit' }}>
                    <DeleteOutlinedIcon />
                  </ListItemDecorator>
                  Delete
                </MenuItem>
              )}
            </Menu>
          </Dropdown>
        )}
      </Box>

      {!isSharingOn && (
        <OrgArtifactNotice
          data-testid="org-artifact-readonly-notice"
          title={`Sharing is turned off for ${artifact.organization.name}.`}
          detail="You can still read this."
        />
      )}
      {renderNotice()}
      <OrgArtifactFrame title={artifact.title} document={shown.document} />

      {dialog === 'update' && canUpdate && (
        <UpdateOrgArtifactDialog
          artifact={artifact}
          baseVersion={shown.version}
          onClose={closeDialog}
          onUpdated={version => void onUpdated(version)}
          onShowTheirs={() => {
            closeDialog();
            setUpdatedVersion(null);
            void showLatest();
          }}
        />
      )}
      {/* Managers can lower their own access, which ends this dialog too. */}
      {dialog === 'access' && canManage && (
        <OrgArtifactAccessDialog artifact={artifact} isSharingOn={isSharingOn} onClose={closeDialog} />
      )}
      <OrgArtifactConfirmDialog
        open={dialog === 'delete' && canManage}
        title="Delete the organization's copy?"
        detail="You can restore it for 30 days."
        pending={remove.isPending}
        onCancel={closeDialog}
        onConfirm={onDelete}
        data-testid="org-artifact-delete-dialog"
      />
      <OrgArtifactConfirmDialog
        open={dialog === 'deleteVersions' && canManage}
        title="Delete earlier versions?"
        detail="The current version stays. This can't be undone."
        pending={deleteEarlierVersions.isPending}
        onCancel={closeDialog}
        onConfirm={onDeleteVersions}
        data-testid="org-artifact-delete-versions-dialog"
      />
    </Box>
  );
}

const RouterIconButton = createLink(IconButton);

const BackButton = () => (
  <Tooltip title="Back to artifacts" size="sm">
    <RouterIconButton
      to={LIST_LINK.to}
      search={LIST_LINK.search}
      size="sm"
      variant="plain"
      color="neutral"
      aria-label="Back to artifacts"
      data-testid="org-artifact-back-btn"
    >
      <ArrowBackIcon />
    </RouterIconButton>
  </Tooltip>
);

function PageMessage({
  testId,
  title,
  detail,
  action,
}: {
  testId: string;
  title: string;
  detail?: string;
  action?: React.ReactNode;
}) {
  return (
    <Box sx={{ p: { xs: 1, sm: 2 }, height: '100%' }}>
      <BackButton />
      <Box
        role="status"
        data-testid={testId}
        sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, pt: 10, textAlign: 'center' }}
      >
        <Typography level="title-md">{title}</Typography>
        {detail && (
          <Typography level="body-sm" textColor="text.tertiary">
            {detail}
          </Typography>
        )}
        {action}
      </Box>
    </Box>
  );
}

const PageSkeleton = () => (
  <Box sx={{ p: { xs: 1, sm: 2 } }} data-testid="org-artifact-loading">
    <Skeleton variant="text" level="title-md" width="14rem" />
    <Skeleton variant="text" level="body-xs" width="10rem" />
    <Skeleton variant="rectangular" height="60vh" sx={{ mt: 2, borderRadius: 'md' }} />
  </Box>
);

export default OrgArtifactPage;
