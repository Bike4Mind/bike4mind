import React, { useState } from 'react';
import { Link as RouterLink, useNavigate, useParams } from '@tanstack/react-router';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Divider,
  Link,
  Modal,
  ModalClose,
  ModalDialog,
  Sheet,
  ToggleButtonGroup,
  Typography,
} from '@mui/joy';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import PublishIcon from '@mui/icons-material/Publish';
import PublicIcon from '@mui/icons-material/Public';
import LinkIcon from '@mui/icons-material/Link';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import CodeIcon from '@mui/icons-material/Code';
import DesktopWindowsOutlinedIcon from '@mui/icons-material/DesktopWindowsOutlined';
import SmartphoneOutlinedIcon from '@mui/icons-material/SmartphoneOutlined';
import type { IArtifactDocument } from '@bike4mind/common';
import { useArtifact, useArtifactVersionContent, type ArtifactDetailSource } from '@client/app/hooks/data/artifacts';
import HighlightedCode from '@client/app/components/common/HighlightedCode';
import { ArtifactContentView } from '@client/app/components/artifacts/library/ArtifactContentView';
import { ArtifactActionsMenu } from '@client/app/components/artifacts/library/ArtifactActionsMenu';
import { ArtifactStatusBadge, LiveDot } from '@client/app/components/artifacts/library/ArtifactStatusBadge';
import { ArtifactSourceLine, getArtifactSourceLink } from '@client/app/components/artifacts/library/ArtifactSourceLine';
import { useArtifactLivePages } from '@client/app/components/artifacts/library/ArtifactManageAccessModal';
import {
  ArtifactViewsPanel,
  DetailRow,
  PanelHeading,
} from '@client/app/components/artifacts/library/ArtifactViewsPanel';
import { ArtifactVersionsPanel } from '@client/app/components/artifacts/library/ArtifactVersionsPanel';
import {
  absoluteLiveUrl,
  displayTitle,
  useArtifactActions,
  type ArtifactActionTarget,
} from '@client/app/components/artifacts/library/useArtifactActions';
import {
  formatArtifactDate,
  formatRelativeDate,
  getArtifactTypeLabel,
  shortLiveUrl,
} from '@client/app/components/artifacts/library/artifactLibraryFormat';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { toArtifactSharePath, type ManagedArtifact } from '@client/app/utils/publishApi';

const CenteredSpinner = () => (
  <Box sx={{ display: 'flex', justifyContent: 'center', py: 6, flex: 1 }}>
    <CircularProgress size="sm" data-testid="artifact-page-loading" />
  </Box>
);

/** The preview's width: the page as it is, or a phone-sized column. */
type PreviewWidth = 'desktop' | 'mobile';
const MOBILE_PREVIEW_WIDTH = 390;
const SIDE_PANEL_WIDTH = 320;

/** The live URL as the header's centrepiece: dot, short URL and a Copy button. */
function LiveUrlPill({ url, onCopy }: { url: string; onCopy: () => void }) {
  return (
    <Sheet
      variant="outlined"
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        pl: 1.25,
        pr: 0.5,
        py: 0.25,
        borderRadius: 'md',
        minWidth: 0,
        maxWidth: { xs: '100%', md: 340 },
        bgcolor: 'background.level1',
      }}
    >
      <LiveDot />
      <Typography
        level="body-sm"
        noWrap
        title={url}
        data-testid="artifact-live-url"
        sx={{ fontFamily: 'code', minWidth: 0, flex: 1 }}
      >
        {shortLiveUrl(url)}
      </Typography>
      <Button
        size="sm"
        variant="plain"
        color="neutral"
        startDecorator={<LinkIcon />}
        onClick={onCopy}
        data-testid="artifact-live-copy-btn"
      >
        Copy
      </Button>
    </Sheet>
  );
}

/** A toolbar button's word; a phone keeps only the icon (the button carries the aria-label). */
const ToolLabel = ({ children }: { children: string }) => (
  <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
    {children}
  </Box>
);

/** Width toggle, Source and Full screen, floating over the bottom of the preview. */
function PreviewToolbar({
  width,
  onWidthChange,
  showSource,
  onToggleSource,
  onFullScreen,
}: {
  width: PreviewWidth;
  onWidthChange: (next: PreviewWidth) => void;
  showSource: boolean;
  onToggleSource: () => void;
  onFullScreen: () => void;
}) {
  return (
    <Sheet
      variant="outlined"
      data-testid="artifact-preview-toolbar"
      sx={{
        position: 'absolute',
        left: '50%',
        bottom: 16,
        transform: 'translateX(-50%)',
        zIndex: 2,
        display: 'flex',
        alignItems: 'center',
        gap: 0.25,
        p: 0.5,
        borderRadius: 'lg',
        boxShadow: 'md',
        bgcolor: 'background.surface',
        whiteSpace: 'nowrap',
        '& .MuiButton-startDecorator': { mr: { xs: 0, sm: 0.75 } },
      }}
    >
      <ToggleButtonGroup
        size="sm"
        variant="plain"
        value={showSource ? null : width}
        onChange={(_event, value: PreviewWidth | null) => {
          if (!value) return;
          onWidthChange(value);
          if (showSource) onToggleSource();
        }}
        aria-label="Preview width"
      >
        <Button
          value="desktop"
          startDecorator={<DesktopWindowsOutlinedIcon />}
          data-testid="artifact-preview-desktop-btn"
          aria-label="Desktop"
        >
          <ToolLabel>Desktop</ToolLabel>
        </Button>
        <Button
          value="mobile"
          startDecorator={<SmartphoneOutlinedIcon />}
          data-testid="artifact-preview-mobile-btn"
          aria-label="Mobile"
        >
          <ToolLabel>Mobile</ToolLabel>
        </Button>
      </ToggleButtonGroup>
      <Button
        size="sm"
        variant={showSource ? 'soft' : 'plain'}
        color="neutral"
        startDecorator={<CodeIcon />}
        aria-pressed={showSource}
        onClick={onToggleSource}
        data-testid="artifact-preview-source-btn"
        aria-label="Source"
      >
        <ToolLabel>Source</ToolLabel>
      </Button>
      <Button
        size="sm"
        variant="plain"
        color="neutral"
        startDecorator={<FullscreenIcon />}
        onClick={onFullScreen}
        data-testid="artifact-page-fullscreen-btn"
        aria-label="Full screen"
      >
        <ToolLabel>Full screen</ToolLabel>
      </Button>
    </Sheet>
  );
}

/** The side panel's Details: type, where it came from, created and updated. */
function ArtifactDetails({
  artifact,
  filed,
}: {
  artifact: Pick<IArtifactDocument, 'type' | 'createdAt' | 'updatedAt'>;
  /** Where it was filed and whether that still exists; never sent to a public reader. */
  filed: { artifact: IArtifactDocument; source: ArtifactDetailSource } | null;
}) {
  return (
    <Box component="section" aria-label="Details" data-testid="artifact-page-meta">
      <PanelHeading>Details</PanelHeading>
      <DetailRow label="Type">{getArtifactTypeLabel(artifact.type)}</DetailRow>
      {filed && (
        <DetailRow label="Source">
          <ArtifactSourceLine
            artifact={{
              sessionId: filed.artifact.sessionId,
              projectId: filed.artifact.projectId,
              sourceExists: filed.source.exists,
              sourceName: filed.source.name,
            }}
          />
        </DetailRow>
      )}
      {artifact.createdAt && <DetailRow label="Created">{formatArtifactDate(artifact.createdAt)}</DetailRow>}
      <DetailRow label="Updated">{formatRelativeDate(artifact.updatedAt)}</DetailRow>
    </Box>
  );
}

/**
 * One artifact at `/artifacts/$id`, preview first: the header carries the live link, the preview
 * takes the width, and a slim side panel holds views, details and versions.
 */
const ArtifactPage: React.FC = () => {
  const { id } = useParams({ strict: false }) as { id: string };
  const navigate = useNavigate();
  const { data, isPending, error } = useArtifact(id, { includeContent: true, includeSource: true });
  // null follows the artifact's current version; a number pins an older one.
  const [pinnedVersion, setPinnedVersion] = useState<number | null>(null);
  const [fullScreen, setFullScreen] = useState(false);
  const [previewWidth, setPreviewWidth] = useState<PreviewWidth>('desktop');
  const [showSource, setShowSource] = useState(false);

  const artifact = data?.artifact;
  const isOwner = data?.access === 'owner';
  const {
    data: livePages,
    isError: livePagesFailed,
    refetch: refetchLivePages,
  } = useArtifactLivePages(isOwner && artifact ? artifact.id : null);
  const livePage: ManagedArtifact | undefined = livePages?.pages[0];
  const actions = useArtifactActions({ isOwner, onDeleted: () => navigate({ to: '/artifacts' }) });

  const isViewingOlderVersion = pinnedVersion !== null && pinnedVersion !== artifact?.version;
  const {
    data: olderVersion,
    isPending: olderVersionPending,
    error: olderVersionError,
  } = useArtifactVersionContent(isViewingOlderVersion ? id : null, isViewingOlderVersion ? pinnedVersion : null);

  const content = isViewingOlderVersion ? olderVersion?.content : data?.content?.content;
  const ownerArtifact = isOwner && data ? data.artifact : null;
  // A public reader's view has no session or project; the server sends a shared reader the source only when they can open it.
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
      <ArtifactContentView
        key={`${artifact.id}:${pinnedVersion ?? 'current'}`}
        artifact={artifact}
        content={content}
        chromeless
      />
    );
  };

  const renderPreview = () => {
    if (isViewingOlderVersion && olderVersionPending) return <CenteredSpinner />;
    if (isViewingOlderVersion && olderVersionError) {
      return (
        <Alert color="danger" sx={{ m: 2, alignSelf: 'flex-start' }} data-testid="artifact-page-version-error">
          Could not load this version.
        </Alert>
      );
    }
    if (content === undefined) {
      return (
        <Alert color="warning" sx={{ m: 2, alignSelf: 'flex-start' }} data-testid="artifact-page-no-content">
          This version has no content.
        </Alert>
      );
    }
    if (showSource) {
      return (
        <Box data-testid="artifact-page-source" sx={{ flex: 1, minWidth: 0, overflow: 'auto', pb: 9 }}>
          <HighlightedCode code={content} wrapLongLines customStyle={{ minHeight: '100%', borderRadius: 0 }} />
        </Box>
      );
    }
    return (
      <Box
        data-testid="artifact-page-preview-frame"
        data-width={previewWidth}
        sx={{
          flex: 1,
          display: 'flex',
          minWidth: 0,
          mx: 'auto',
          width: '100%',
          maxWidth: previewWidth === 'mobile' ? MOBILE_PREVIEW_WIDTH : 'none',
          ...(previewWidth === 'mobile' ? { borderInline: '1px solid', borderColor: 'divider' } : {}),
        }}
      >
        {!fullScreen && renderViewer()}
      </Box>
    );
  };

  if (isPending) {
    return (
      <Box sx={{ p: { xs: 2, sm: 3 } }} data-testid="artifact-page">
        <BackLink />
        <CenteredSpinner />
      </Box>
    );
  }

  if (error || !artifact) {
    return (
      <Box sx={{ p: { xs: 2, sm: 3 }, display: 'flex', flexDirection: 'column', gap: 2 }} data-testid="artifact-page">
        <BackLink />
        <Alert color="neutral" sx={{ alignSelf: 'flex-start' }} data-testid="artifact-page-not-found">
          This artifact does not exist, or you do not have access to it.
        </Alert>
      </Box>
    );
  }

  const title = displayTitle(artifact.title);

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        p: { xs: 2, sm: 3 },
        gap: 2,
        minWidth: 0,
        overflowY: 'auto',
        ...scrollbarStyles,
      }}
      data-testid="artifact-page"
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        <BackLink />
        <Typography level="body-sm" textColor="text.tertiary" aria-hidden>
          /
        </Typography>
        <Typography level="body-sm" noWrap sx={{ minWidth: 0 }}>
          {title}
        </Typography>
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 2, rowGap: 1.25, minWidth: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0, flex: '1 1 auto' }}>
          <Typography level="h3" noWrap data-testid="artifact-page-title" sx={{ minWidth: 0 }}>
            {title}
          </Typography>
          {isOwner && livePages && (
            <Box sx={{ flex: 'none' }}>
              <ArtifactStatusBadge
                live={livePage ? { visibility: livePage.visibility, gateKind: livePage.gateKind ?? null } : null}
                data-testid="artifact-page-status"
              />
            </Box>
          )}
        </Box>
        {target && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
            {target.live && livePath ? (
              <>
                <LiveUrlPill url={absoluteLiveUrl(livePath)} onCopy={() => void actions.copyLiveLink(target)} />
                <Button
                  variant="outlined"
                  color="neutral"
                  startDecorator={<OpenInNewIcon />}
                  onClick={() => actions.openLivePage(target)}
                  data-testid="artifact-live-open-btn"
                >
                  Open
                </Button>
                <Button
                  startDecorator={<PublicIcon />}
                  onClick={() => actions.manageAccess(target)}
                  data-testid="artifact-share-btn"
                >
                  Share
                </Button>
              </>
            ) : (
              <Button
                startDecorator={<PublishIcon />}
                onClick={() => void actions.publish(target)}
                data-testid="artifact-publish-btn"
              >
                Publish
              </Button>
            )}
            <ArtifactActionsMenu
              target={target}
              actions={actions}
              sourceLink={sourceLink}
              placement="detail"
              data-testid="artifact-page-menu"
            />
          </Box>
        )}
      </Box>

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

      <Box
        sx={{
          // Stacked, the page scrolls; side by side, the row fills the page and the panel scrolls itself.
          flex: { xs: 'none', lg: '1 1 0' },
          minHeight: { lg: 480 },
          gridTemplateRows: { lg: 'minmax(0, 1fr)' },
          display: 'grid',
          gap: 2,
          gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: `minmax(0, 1fr) ${SIDE_PANEL_WIDTH}px` },
        }}
      >
        <Sheet
          variant="outlined"
          sx={{
            position: 'relative',
            // The viewers size to their parent, so a stacked preview needs a height of its own.
            height: { xs: 'max(480px, 65vh)', lg: 'auto' },
            borderRadius: 'lg',
            overflow: 'hidden',
            display: 'flex',
            minWidth: 0,
          }}
        >
          {renderPreview()}
          {content !== undefined && (
            <PreviewToolbar
              width={previewWidth}
              onWidthChange={setPreviewWidth}
              showSource={showSource}
              onToggleSource={() => setShowSource(current => !current)}
              onFullScreen={() => setFullScreen(true)}
            />
          )}
        </Sheet>

        <Box
          component="aside"
          data-testid="artifact-page-side-panel"
          sx={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, overflowY: { lg: 'auto' } }}
        >
          {livePage && (
            <>
              <ArtifactViewsPanel
                viewCount={livePage.viewCount ?? 0}
                viewsLast7Days={livePage.viewsLast7Days}
                lastViewedAt={livePage.lastViewedAt}
              />
              <Divider />
            </>
          )}
          <ArtifactDetails
            artifact={artifact}
            filed={data && data.access !== 'public' && source ? { artifact: data.artifact, source } : null}
          />
          {data?.access !== 'public' && (
            <>
              <Divider />
              <ArtifactVersionsPanel
                artifactId={artifact.id}
                currentVersion={artifact.version}
                updatedAt={artifact.updatedAt}
                selectedVersion={pinnedVersion ?? artifact.version}
                onSelect={setPinnedVersion}
              />
            </>
          )}
        </Box>
      </Box>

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

function BackLink() {
  return (
    <Link component={RouterLink} to="/artifacts" level="body-sm" data-testid="artifact-page-back-link" color="neutral">
      Artifacts
    </Link>
  );
}

export default ArtifactPage;
