import { useEffect, useRef, useState, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import Sheet from '@mui/joy/Sheet';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type {
  ChatArtifactLive,
  ChatArtifactPublish,
  ChatArtifactPublishVisibility,
  ChatArtifactSummary,
  ChatArtifactVersionSummary,
  ChatArtifactView,
} from '@shared/chat';
import { ArtifactCard } from '../ArtifactCard';
import { ArtifactPublishControl, type ManageAccess } from '../ArtifactPublishControl';
import { relativeDate, sourceLine, typeLabel } from '../artifactLibrary';
import {
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  ExpandIcon,
  ExternalLinkIcon,
  MoreIcon,
  PenIcon,
  TrashIcon,
} from '../icons';
import { thinScrollbarSx } from '../layout';
import { ArtifactStatusBadge, liveHelpLine } from './artifactLive';
import { toTarget, type ArtifactActions, type ArtifactTarget } from './useArtifactActions';
import type { ArtifactsApi, CardBody } from './useArtifactsFeed';

export const DETAIL_PANE_WIDTH = 420;

type VersionList =
  { state: 'loading' } | { state: 'ready'; versions: ChatArtifactVersionSummary[] } | { state: 'error' };

type VersionBody = { state: 'loading' } | { state: 'ready'; content: string } | { state: 'error'; error: string };

type CopyState = 'idle' | 'copied' | 'failed';

function useVersionList(api: Pick<ArtifactsApi, 'listArtifactVersions'>, id: string): VersionList {
  const [list, setList] = useState<VersionList>({ state: 'loading' });
  useEffect(() => {
    let live = true;
    setList({ state: 'loading' });
    api.listArtifactVersions(id).then(
      result => live && setList(result.error ? { state: 'error' } : { state: 'ready', versions: result.versions }),
      () => live && setList({ state: 'error' })
    );
    return () => {
      live = false;
    };
  }, [api, id]);
  return list;
}

/** One older version's body, read when the user picks it; null `version` means the current body. */
function useVersionBody(
  api: Pick<ArtifactsApi, 'readArtifactVersion'>,
  id: string,
  version: number | null
): VersionBody | null {
  const [body, setBody] = useState<VersionBody | null>(null);
  useEffect(() => {
    if (version === null) {
      setBody(null);
      return;
    }
    let live = true;
    setBody({ state: 'loading' });
    api.readArtifactVersion(id, version).then(
      result =>
        live &&
        setBody(
          result.version
            ? { state: 'ready', content: result.version.content }
            : { state: 'error', error: result.error ?? 'Could not load this version.' }
        ),
      () => live && setBody({ state: 'error', error: 'Could not load this version.' })
    );
    return () => {
      live = false;
    };
  }, [api, id, version]);
  return body;
}

function Meta({ summary }: { summary: ChatArtifactSummary }) {
  const updated = relativeDate(summary.updatedAt);
  return (
    <Stack direction="row" spacing={0.75} alignItems="center" sx={{ minWidth: 0, mt: 0.25 }}>
      <ArtifactStatusBadge live={summary.live} testId="artifacts-place-detail-status" />
      <Chip size="sm" variant="soft" color="neutral" data-testid="artifacts-place-detail-type">
        {typeLabel(summary.type)}
      </Chip>
      <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="artifacts-place-detail-meta">
        {[
          `v${summary.currentVersion ?? 1}`,
          summary.live &&
            `${summary.live.viewCount.toLocaleString()} ${summary.live.viewCount === 1 ? 'view' : 'views'}`,
          updated && `Updated ${updated === 'now' ? 'just now' : `${updated} ago`}`,
        ]
          .filter(Boolean)
          .join(' \u00b7 ')}
      </Typography>
    </Stack>
  );
}

/** Desktop edits the three rungs; a project page or one behind a gate is shown, and edited on the web. */
export function toManageAccess(live: ChatArtifactLive, onChangeOnWeb: (() => void) | undefined): ManageAccess {
  const gate = live.gateKind ?? (live.visibility === 'project' ? 'project' : undefined);
  const visibility = live.visibility === 'public' || live.visibility === 'organization' ? live.visibility : 'private';
  return {
    publicId: live.publicId,
    visibility,
    ...(gate ? { gate } : {}),
    ...(onChangeOnWeb ? { onChangeOnWeb } : {}),
  };
}

/** The live link under the header: shown only when live, with who can open it and how often it was. */
function LiveBar({ target, actions }: { target: ArtifactTarget; actions: ArtifactActions }) {
  const live = target.live;
  if (!live) return null;
  return (
    <Sheet
      variant="soft"
      color="neutral"
      sx={{ borderRadius: 'md', px: 1.5, py: 1, minWidth: 0, flexShrink: 0 }}
      data-testid="artifacts-place-live-bar"
    >
      <Stack direction="row" spacing={1} alignItems="center" sx={{ minWidth: 0 }}>
        <Chip size="sm" variant="soft" color="success" data-testid="artifacts-place-live-chip">
          Live
        </Chip>
        <Typography
          level="body-xs"
          noWrap
          title={live.url}
          sx={{ flex: 1, minWidth: 0, fontFamily: 'code', color: 'text.primary' }}
          data-testid="artifacts-place-live-url"
        >
          {live.url}
        </Typography>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          startDecorator={<CopyIcon />}
          aria-label="Copy live link"
          onClick={() => actions.copyLiveLink(target)}
          data-testid="artifacts-place-live-copy-btn"
        >
          Copy link
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          startDecorator={<ExternalLinkIcon />}
          aria-label="Open live page"
          onClick={() => actions.openLivePage(target)}
          data-testid="artifacts-place-live-open-btn"
        >
          Open
        </Button>
      </Stack>
      <Typography level="body-xs" textColor="text.secondary" sx={{ mt: 0.5 }} data-testid="artifacts-place-live-help">
        {liveHelpLine(live)}
      </Typography>
    </Sheet>
  );
}

function VersionsList({
  list,
  current,
  selected,
  onSelect,
}: {
  list: VersionList;
  current: number | undefined;
  selected: number | null;
  onSelect: (version: number | null) => void;
}) {
  let content: ReactNode;
  if (list.state === 'loading') {
    content = <CircularProgress size="sm" sx={{ '--CircularProgress-size': '16px' }} />;
  } else if (list.state === 'error') {
    content = (
      <Typography level="body-xs" textColor="text.tertiary" data-testid="artifacts-place-versions-error">
        Could not load the versions.
      </Typography>
    );
  } else if (list.versions.length === 0) {
    content = (
      <Typography level="body-xs" textColor="text.tertiary" data-testid="artifacts-place-versions-empty">
        No earlier versions.
      </Typography>
    );
  } else {
    const currentVersion = current ?? list.versions[0]?.version;
    content = (
      <Box
        sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'sm', overflow: 'hidden' }}
        data-testid="artifacts-place-versions-list"
      >
        {list.versions.map(entry => {
          const isCurrent = entry.version === currentVersion;
          const active = isCurrent ? selected === null : selected === entry.version;
          return (
            <Box
              key={entry.version}
              component="button"
              type="button"
              onClick={() => onSelect(isCurrent ? null : entry.version)}
              aria-pressed={active}
              data-testid={`artifacts-place-version-${entry.version}-btn`}
              sx={theme => ({
                all: 'unset',
                boxSizing: 'border-box',
                display: 'flex',
                width: '100%',
                alignItems: 'center',
                gap: 1,
                px: 1.25,
                py: 0.75,
                cursor: 'pointer',
                bgcolor: active ? 'neutral.softBg' : undefined,
                '&:not(:last-of-type)': { borderBottom: '1px solid', borderColor: 'divider' },
                '&:hover': { bgcolor: 'neutral.softHoverBg' },
                [theme.focus.selector]: theme.focus.default,
              })}
            >
              <Typography level="body-sm" sx={{ flex: 1, minWidth: 0 }} noWrap>
                {`v${entry.version}${isCurrent ? ' (current)' : ''}${entry.versionTag && entry.versionTag !== `v${entry.version}` ? ` - ${entry.versionTag}` : ''}`}
              </Typography>
              <Typography level="body-xs" textColor="text.tertiary" noWrap>
                {relativeDate(entry.createdAt)}
              </Typography>
            </Box>
          );
        })}
      </Box>
    );
  }
  return (
    <Stack spacing={0.75} data-testid="artifacts-place-versions">
      <Typography
        level="body-xs"
        textColor="text.tertiary"
        sx={{ textTransform: 'uppercase', letterSpacing: '0.05em' }}
      >
        Versions
      </Typography>
      {content}
    </Stack>
  );
}

/**
 * The opened artifact beside the grid, or filling the main area when expanded: a live preview
 * through the same card the transcript draws (so an artifact is isolated the same way wherever it
 * is met), the actions, and its stored versions. Picking a version previews that version's body;
 * Copy and Open in chat act on what is on screen, Publish always on the current body.
 */
export function ArtifactDetailPane({
  summary,
  body,
  expanded,
  api,
  webUrl,
  onRetry,
  onToggleExpanded,
  onClose,
  onOpenInChat,
  actions,
  settling,
  publishRequest,
  onPublished,
  onAccessChanged,
}: {
  summary: ChatArtifactSummary;
  /** The current body, from the shared card-body cache. */
  body: CardBody | undefined;
  expanded: boolean;
  api: ArtifactsApi;
  /** The artifact's page in the web app, or null when there is no environment to open. */
  webUrl: string | null;
  onRetry: () => void;
  onToggleExpanded: () => void;
  onClose: () => void;
  onOpenInChat: (artifact: ChatArtifactView, summary: ChatArtifactSummary) => void;
  actions: ArtifactActions;
  /**
   * True while the list is being re-read, so the live state shown may be about to change. The
   * actions that depend on it stay disabled until it lands: Delete must know whether to offer
   * taking the live page down.
   */
  settling: boolean;
  /** Asks for the publish form (Publish... or Manage access...) from outside the pane, once per `nonce`. */
  publishRequest: { id: string; nonce: number } | null;
  onPublished: (result: ChatArtifactPublish) => void;
  onAccessChanged: (visibility: ChatArtifactPublishVisibility) => void;
}) {
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  // Whether the form opened as Manage access. Held from the opening, so publishing from it (which
  // makes the artifact live) keeps showing its outcome instead of remounting as Manage access.
  const [manageForm, setManageForm] = useState(false);
  const [copy, setCopy] = useState<CopyState>('idle');
  const [menuOpen, setMenuOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const versions = useVersionList(api, summary.id);
  const versionBody = useVersionBody(api, summary.id, selectedVersion);

  const handledRequest = useRef(0);
  useEffect(() => {
    if (!publishRequest || publishRequest.id !== summary.id || publishRequest.nonce === handledRequest.current) return;
    handledRequest.current = publishRequest.nonce;
    setManageForm(summary.live != null);
    setPublishOpen(true);
  }, [publishRequest, summary.id, summary.live]);

  useEffect(() => {
    if (copy === 'idle') return;
    const timer = window.setTimeout(() => setCopy('idle'), 1500);
    return () => window.clearTimeout(timer);
  }, [copy]);

  const current: ChatArtifactView | null = body?.state === 'ready' ? body.artifact : null;
  const shown: ChatArtifactView | null =
    selectedVersion === null
      ? current
      : versionBody?.state === 'ready'
        ? { id: summary.id, type: summary.type, title: summary.title, content: versionBody.content }
        : null;
  const shownError =
    selectedVersion === null
      ? body?.state === 'error'
        ? body.error
        : null
      : versionBody?.state === 'error'
        ? versionBody.error
        : null;

  const copyContent = async () => {
    if (!shown) return;
    try {
      await navigator.clipboard.writeText(shown.content);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };

  const live = summary.live ?? null;
  const target = toTarget(summary);
  const closeMenu = () => setMenuOpen(false);
  const run = (act: () => void) => () => {
    closeMenu();
    act();
  };

  const moreMenu = (
    <>
      <IconButton
        ref={moreButton}
        size="sm"
        variant="outlined"
        color="neutral"
        aria-label={`More actions for ${summary.title}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen(open => !open)}
        onKeyDown={event => event.key === 'Escape' && menuOpen && closeMenu()}
        data-testid="artifacts-place-detail-more-btn"
      >
        <MoreIcon />
      </IconButton>
      <Menu
        open={menuOpen}
        anchorEl={moreButton.current}
        onClose={closeMenu}
        placement="bottom-end"
        size="sm"
        sx={{ minWidth: 190, zIndex: 1300 }}
        data-testid="artifacts-place-detail-menu"
      >
        <MenuItem onClick={run(() => actions.requestRename(target))} data-testid="artifacts-place-menu-rename">
          <ListItemDecorator>
            <PenIcon />
          </ListItemDecorator>
          Rename...
        </MenuItem>
        <Tooltip title="Coming soon" size="sm" placement="left">
          {/* A disabled item fires no pointer events, so the tooltip hangs off this wrapper. */}
          <span>
            <MenuItem disabled data-testid="artifacts-place-install-app-btn">
              Install as app
              <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto', pl: 2 }}>
                Soon
              </Typography>
            </MenuItem>
          </span>
        </Tooltip>
        <MenuItem onClick={run(() => actions.download(target))} data-testid="artifacts-place-menu-download">
          <ListItemDecorator>
            <DownloadIcon />
          </ListItemDecorator>
          Download
        </MenuItem>
        <ListDivider />
        {live && (
          <MenuItem
            disabled={settling}
            onClick={run(() => actions.requestUnpublish(target))}
            data-testid="artifacts-place-menu-unpublish"
          >
            Unpublish...
          </MenuItem>
        )}
        <MenuItem
          color="danger"
          disabled={settling}
          onClick={run(() => actions.requestDelete(target))}
          data-testid="artifacts-place-menu-delete"
        >
          <ListItemDecorator>
            <TrashIcon />
          </ListItemDecorator>
          Delete...
        </MenuItem>
      </Menu>
    </>
  );

  const actionRow = (
    <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" data-testid="artifacts-place-detail-actions">
      <Button
        size="sm"
        variant="solid"
        color="primary"
        disabled={!shown}
        onClick={() => shown && onOpenInChat(shown, summary)}
        data-testid="artifacts-place-open-in-chat-btn"
      >
        Open in chat
      </Button>
      <Button
        size="sm"
        variant="outlined"
        color={copy === 'failed' ? 'danger' : 'neutral'}
        disabled={!shown}
        onClick={() => void copyContent()}
        data-testid="artifacts-place-copy-btn"
      >
        {copy === 'copied' ? 'Copied' : copy === 'failed' ? 'Copy failed' : 'Copy'}
      </Button>
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        disabled={!current || settling}
        aria-expanded={publishOpen}
        onClick={() => {
          setManageForm(live !== null);
          setPublishOpen(open => !open);
        }}
        data-testid="artifacts-place-publish-btn"
      >
        {live ? 'Manage access...' : 'Publish...'}
      </Button>
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        disabled={!webUrl}
        endDecorator={<ExternalLinkIcon />}
        onClick={() => webUrl && void window.b4m.shell.openExternal(webUrl)}
        data-testid="artifacts-place-open-on-web-btn"
      >
        Open on web
      </Button>
      {moreMenu}
    </Stack>
  );

  const headerButtons = (
    <Stack direction="row" spacing={0.25} sx={{ flexShrink: 0 }}>
      <Tooltip title={expanded ? 'Collapse' : 'Expand'} size="sm">
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={expanded ? 'Collapse artifact' : 'Expand artifact'}
          onClick={onToggleExpanded}
          data-testid={expanded ? 'artifacts-place-collapse-btn' : 'artifacts-place-expand-btn'}
        >
          <ExpandIcon expanded={expanded} />
        </IconButton>
      </Tooltip>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label="Close artifact"
        onClick={onClose}
        data-testid="artifacts-place-detail-close-btn"
      >
        <CloseIcon />
      </IconButton>
    </Stack>
  );

  let preview: ReactNode;
  if (shown) {
    preview = (
      <ArtifactCard key={`${summary.id}:${selectedVersion ?? 'current'}`} artifact={shown} fill showPublish={false} />
    );
  } else if (shownError) {
    preview = (
      <Alert
        size="sm"
        color="danger"
        variant="soft"
        endDecorator={
          selectedVersion === null ? (
            <Button
              size="sm"
              variant="outlined"
              color="danger"
              onClick={onRetry}
              data-testid="artifacts-place-detail-retry-btn"
            >
              Try again
            </Button>
          ) : undefined
        }
        data-testid="artifacts-place-detail-error"
      >
        {shownError}
      </Alert>
    );
  } else {
    preview = (
      <Stack
        alignItems="center"
        justifyContent="center"
        sx={{ height: '100%' }}
        data-testid="artifacts-place-detail-loading"
      >
        <CircularProgress size="sm" />
      </Stack>
    );
  }

  const publish = publishOpen && current && (
    <ArtifactPublishControl
      // Keyed by the mode it opened in, so each starts from its own defaults.
      key={manageForm ? 'manage' : 'publish'}
      artifact={current}
      defaultOpen
      manage={
        manageForm && live
          ? toManageAccess(live, webUrl ? () => void window.b4m.shell.openExternal(webUrl) : undefined)
          : undefined
      }
      onPublished={onPublished}
      onAccessChanged={onAccessChanged}
      onClose={() => setPublishOpen(false)}
    />
  );
  const liveBar = live && <LiveBar target={target} actions={actions} />;
  const versionsList = (
    <VersionsList
      list={versions}
      current={summary.currentVersion}
      selected={selectedVersion}
      onSelect={setSelectedVersion}
    />
  );

  const title = (
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Typography level="title-md" noWrap title={summary.title} data-testid="artifacts-place-detail-title">
        {summary.title}
      </Typography>
      <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="artifacts-place-detail-source">
        {sourceLine(summary.source)}
      </Typography>
      <Meta summary={summary} />
    </Box>
  );

  if (expanded) {
    return (
      <Stack sx={{ flex: 1, minWidth: 0, minHeight: 0 }} data-testid="artifacts-place-detail" data-expanded="true">
        <Stack
          direction="row"
          spacing={1.5}
          alignItems="flex-start"
          sx={{ px: 2, py: 1.25, borderBottom: '1px solid', borderColor: 'divider' }}
        >
          {title}
          {actionRow}
          {headerButtons}
        </Stack>
        <Stack direction="row" spacing={2} sx={{ flex: 1, minHeight: 0, p: 2 }}>
          <Stack spacing={1.5} sx={{ flex: 1, minWidth: 0, minHeight: 0 }}>
            {liveBar}
            <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>{preview}</Box>
          </Stack>
          <Stack spacing={1.5} sx={{ width: 260, flexShrink: 0, overflowY: 'auto', ...thinScrollbarSx }}>
            {publish}
            {versionsList}
          </Stack>
        </Stack>
      </Stack>
    );
  }

  return (
    <Stack
      sx={{
        width: DETAIL_PANE_WIDTH,
        flexShrink: 0,
        minHeight: 0,
        borderLeft: '1px solid',
        borderColor: 'divider',
        bgcolor: 'background.surface',
      }}
      data-testid="artifacts-place-detail"
      data-expanded="false"
    >
      <Stack direction="row" spacing={1} alignItems="flex-start" sx={{ px: 2, pt: 1.5, pb: 1 }}>
        {title}
        {headerButtons}
      </Stack>
      <Stack spacing={1.5} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 2, pb: 2, ...thinScrollbarSx }}>
        {liveBar}
        <Box sx={{ height: 280, flexShrink: 0, display: 'flex', flexDirection: 'column' }}>{preview}</Box>
        {actionRow}
        {publish}
        {versionsList}
      </Stack>
    </Stack>
  );
}
