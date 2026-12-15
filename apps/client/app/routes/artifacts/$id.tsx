import React, { useState } from 'react';
import { Link as RouterLink, useNavigate, useParams } from '@tanstack/react-router';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  IconButton,
  Link,
  Modal,
  ModalClose,
  ModalDialog,
  Stack,
  Tooltip,
  Typography,
} from '@mui/joy';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import PublishIcon from '@mui/icons-material/Publish';
import ShieldOutlinedIcon from '@mui/icons-material/ShieldOutlined';
import type { IArtifactDocument } from '@bike4mind/common';
import { useArtifact, useArtifactVersionContent, type ArtifactDetailSource } from '@client/app/hooks/data/artifacts';
import { ArtifactVersionDropdown } from '@client/app/components/artifacts/ArtifactVersionDropdown';
import { ArtifactContentView } from '@client/app/components/artifacts/library/ArtifactContentView';
import { ArtifactActionsMenu } from '@client/app/components/artifacts/library/ArtifactActionsMenu';
import { ArtifactLiveBar } from '@client/app/components/artifacts/library/ArtifactLiveBar';
import { ArtifactStatusBadge } from '@client/app/components/artifacts/library/ArtifactStatusBadge';
import { ArtifactTypeChip } from '@client/app/components/artifacts/library/ArtifactLibraryTable';
import { ArtifactSourceLine, getArtifactSourceLink } from '@client/app/components/artifacts/library/ArtifactSourceLine';
import { useArtifactLivePages } from '@client/app/components/artifacts/library/ArtifactManageAccessModal';
import {
  absoluteLiveUrl,
  displayTitle,
  useArtifactActions,
  type ArtifactActionTarget,
} from '@client/app/components/artifacts/library/useArtifactActions';
import { formatArtifactDate } from '@client/app/components/artifacts/library/artifactLibraryFormat';
import { toArtifactSharePath, type ManagedArtifact } from '@client/app/utils/publishApi';

const CenteredSpinner = () => (
  <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
    <CircularProgress size="sm" data-testid="artifact-page-loading" />
  </Box>
);

const SEPARATOR = ' · ';

/** The meta line under the title: type, source, last update and, when live, the view count. */
function ArtifactMeta({
  artifact,
  source,
  livePage,
}: {
  artifact: IArtifactDocument;
  source: ArtifactDetailSource | undefined;
  livePage: ManagedArtifact | undefined;
}) {
  const views = livePage?.viewCount ?? 0;
  return (
    <Typography
      level="body-sm"
      textColor="text.tertiary"
      component="div"
      sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 0.75, rowGap: 0.5 }}
      data-testid="artifact-page-meta"
    >
      <ArtifactTypeChip type={artifact.type} />
      {source && (
        <>
          <span aria-hidden>{SEPARATOR.trim()}</span>
          <span>
            <ArtifactSourceLine
              artifact={{
                sessionId: artifact.sessionId,
                projectId: artifact.projectId,
                sourceExists: source.exists,
                sourceName: source.name,
              }}
            />
          </span>
        </>
      )}
      <span aria-hidden>{SEPARATOR.trim()}</span>
      <span>Updated {formatArtifactDate(artifact.updatedAt)}</span>
      {livePage && (
        <>
          <span aria-hidden>{SEPARATOR.trim()}</span>
          <span data-testid="artifact-page-views">
            {views.toLocaleString()} {views === 1 ? 'view' : 'views'}
          </span>
        </>
      )}
    </Typography>
  );
}

/** One artifact at `/artifacts/$id`: status, live link and publish controls, the version switcher and its viewer. */
const ArtifactPage: React.FC = () => {
  const { id } = useParams({ strict: false }) as { id: string };
  const navigate = useNavigate();
  const { data, isPending, error } = useArtifact(id, { includeContent: true, includeSource: true });
  // null follows the artifact's current version; a number pins an older one.
  const [pinnedVersion, setPinnedVersion] = useState<number | null>(null);
  const [fullScreen, setFullScreen] = useState(false);

  const artifact = data?.artifact;
  const isOwner = data?.access === 'owner';
  const {
    data: livePages,
    isError: livePagesFailed,
    refetch: refetchLivePages,
  } = useArtifactLivePages(isOwner && artifact ? artifact.id : null);
  const livePage = livePages?.pages[0];
  const actions = useArtifactActions({ onDeleted: () => navigate({ to: '/artifacts' }) });

  const isViewingOlderVersion = pinnedVersion !== null && pinnedVersion !== artifact?.version;
  const {
    data: olderVersion,
    isPending: olderVersionPending,
    error: olderVersionError,
  } = useArtifactVersionContent(isViewingOlderVersion ? id : null, isViewingOlderVersion ? pinnedVersion : null);

  const content = isViewingOlderVersion ? olderVersion?.content : data?.content?.content;
  const ownerArtifact = isOwner && data ? data.artifact : null;
  // A public reader's view has no session or project; the server sends a shared reader the source only when they can open it.
  const filedArtifact = data && data.access !== 'public' ? data.artifact : null;
  const source = data && data.access !== 'public' ? data.source : undefined;
  const livePath = livePage ? toArtifactSharePath(livePage.tier, livePage.scopeId, livePage.slug) : null;

  // No actions until the live state is known: a Delete before then could not offer to take the live page down.
  const target: ArtifactActionTarget | null =
    ownerArtifact && livePages
      ? {
          id: ownerArtifact.id,
          title: ownerArtifact.title,
          type: ownerArtifact.type,
          versionCount: ownerArtifact.version ?? 1,
          live:
            livePage && livePath
              ? { url: livePath, viewCount: livePage.viewCount ?? 0, liveCount: livePages.total }
              : null,
          content: data?.content?.content,
        }
      : null;
  const sourceLink =
    ownerArtifact && source
      ? getArtifactSourceLink({
          sessionId: ownerArtifact.sessionId,
          projectId: ownerArtifact.projectId,
          sourceExists: source.exists,
          sourceName: source.name,
        })
      : null;

  const renderViewer = () => {
    if (!artifact || content === undefined) return null;
    return (
      <ArtifactContentView key={`${artifact.id}:${pinnedVersion ?? 'current'}`} artifact={artifact} content={content} />
    );
  };

  const renderBody = () => {
    if (isPending) return <CenteredSpinner />;
    if (error || !artifact) {
      return (
        <Alert color="neutral" sx={{ alignSelf: 'flex-start' }} data-testid="artifact-page-not-found">
          This artifact does not exist, or you do not have access to it.
        </Alert>
      );
    }
    if (isViewingOlderVersion && olderVersionPending) return <CenteredSpinner />;
    if (isViewingOlderVersion && olderVersionError) {
      return (
        <Alert color="danger" sx={{ alignSelf: 'flex-start' }} data-testid="artifact-page-version-error">
          Could not load this version.
        </Alert>
      );
    }
    if (content === undefined) {
      return (
        <Alert color="warning" sx={{ alignSelf: 'flex-start' }} data-testid="artifact-page-no-content">
          This version has no content.
        </Alert>
      );
    }
    return (
      <Box sx={{ position: 'relative', flex: 1, display: 'flex', minWidth: 0 }}>
        {!fullScreen && renderViewer()}
        <Tooltip title="Full screen" size="sm">
          <IconButton
            size="sm"
            variant="soft"
            color="neutral"
            aria-label="Full screen"
            onClick={() => setFullScreen(true)}
            data-testid="artifact-page-fullscreen-btn"
            sx={{ position: 'absolute', top: 8, right: 8, zIndex: 1 }}
          >
            <FullscreenIcon />
          </IconButton>
        </Tooltip>
      </Box>
    );
  };

  return (
    <Box
      sx={{ display: 'flex', flexDirection: 'column', height: '100%', p: { xs: 2, sm: 3 }, gap: 2, minWidth: 0 }}
      data-testid="artifact-page"
    >
      <Link
        component={RouterLink}
        to="/artifacts"
        level="body-sm"
        startDecorator={<ArrowBackIcon sx={{ fontSize: 16 }} />}
        data-testid="artifact-page-back-link"
        sx={{ alignSelf: 'flex-start' }}
      >
        Artifacts
      </Link>

      {artifact && (
        <Stack
          direction={{ xs: 'column', md: 'row' }}
          spacing={{ xs: 1.5, md: 2 }}
          alignItems={{ xs: 'stretch', md: 'flex-start' }}
          justifyContent="space-between"
        >
          <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
              <Typography level="h3" noWrap data-testid="artifact-page-title" sx={{ minWidth: 0 }}>
                {displayTitle(artifact.title)}
              </Typography>
              {isOwner && livePages && (
                <ArtifactStatusBadge
                  live={livePage ? { visibility: livePage.visibility, gateKind: livePage.gateKind ?? null } : null}
                  data-testid="artifact-page-status"
                />
              )}
            </Box>
            {ownerArtifact ? (
              <ArtifactMeta artifact={ownerArtifact} source={source} livePage={livePage} />
            ) : (
              <Typography level="body-sm" textColor="text.tertiary" data-testid="artifact-page-meta">
                {filedArtifact && source && (
                  <>
                    <ArtifactSourceLine
                      artifact={{
                        sessionId: filedArtifact.sessionId,
                        projectId: filedArtifact.projectId,
                        sourceExists: source.exists,
                        sourceName: source.name,
                      }}
                    />
                    {SEPARATOR}
                  </>
                )}
                Updated {formatArtifactDate(artifact.updatedAt)}
              </Typography>
            )}
          </Box>
          {data?.access !== 'public' && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', flex: 'none' }}>
              <ArtifactVersionDropdown
                artifactId={artifact.id}
                currentVersion={artifact.version}
                onVersionChange={setPinnedVersion}
              />
              {target &&
                (target.live ? (
                  <Button
                    variant="outlined"
                    color="neutral"
                    startDecorator={<ShieldOutlinedIcon />}
                    onClick={() => actions.manageAccess(target)}
                    data-testid="artifact-manage-access-btn"
                  >
                    Manage access
                  </Button>
                ) : (
                  <Button
                    startDecorator={<PublishIcon />}
                    onClick={() => void actions.publish(target)}
                    data-testid="artifact-publish-btn"
                  >
                    Publish
                  </Button>
                ))}
              {target && (
                <ArtifactActionsMenu
                  target={target}
                  actions={actions}
                  sourceLink={sourceLink}
                  placement="detail"
                  data-testid="artifact-page-menu"
                />
              )}
            </Box>
          )}
        </Stack>
      )}

      {isOwner && livePagesFailed && (
        <Alert
          color="warning"
          data-testid="artifact-page-live-error"
          endDecorator={
            <Button size="sm" variant="soft" color="warning" onClick={() => void refetchLivePages()}>
              Retry
            </Button>
          }
        >
          Could not load whether this artifact is live. Publishing and deleting wait until it loads.
        </Alert>
      )}

      {livePage && livePath && target?.live && (
        <ArtifactLiveBar
          url={absoluteLiveUrl(livePath)}
          visibility={livePage.visibility}
          gateKind={livePage.gateKind}
          onCopy={() => void actions.copyLiveLink(target)}
          onOpen={() => actions.openLivePage(target)}
        />
      )}

      <Box sx={{ flex: 1, minHeight: 480, display: 'flex' }}>{renderBody()}</Box>

      <Modal open={fullScreen} onClose={() => setFullScreen(false)}>
        <ModalDialog layout="fullscreen" data-testid="artifact-page-fullscreen" sx={{ p: 0, gap: 0 }}>
          <ModalClose aria-label="Exit full screen" sx={{ zIndex: 2 }} />
          <Box sx={{ flex: 1, display: 'flex', minHeight: 0 }}>{renderViewer()}</Box>
        </ModalDialog>
      </Modal>

      {actions.dialogs}
    </Box>
  );
};

export default ArtifactPage;
