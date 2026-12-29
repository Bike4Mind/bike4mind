import { useEffect, useRef, useState, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import ToggleButtonGroup from '@mui/joy/ToggleButtonGroup';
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
import { PAGE_WIDTH } from '../ArtifactThumbnail';
import { ArtifactPublishControl, type ManageAccess } from '../ArtifactPublishControl';
import { formatArtifactDate, sourceLine, typeLabel } from '../artifactLibrary';
import {
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  ExpandIcon,
  ExternalLinkIcon,
  MonitorIcon,
  GlobeIcon,
  MoreIcon,
  PenIcon,
  RailTownIcon,
  PhoneIcon,
  RailCodeIcon,
  TrashIcon,
  UsersIcon,
} from '../icons';
import { thinScrollbarSx } from '../layout';
import { useElementWidth } from '../sessionPanelState';
import { AccessStatus, accessHelp, StatusDot } from './artifactLive';
import { relativeAge, shortLiveUrl, viewsLabel } from './artifactFormat';
import { InstallAppDialog } from './InstallAppDialog';
import { isInstallableType, useInstallAvailability, openApp, type InstalledApps } from './installedApps';
import { toTarget, type ArtifactActions, type ArtifactTarget } from './useArtifactActions';
import type { ArtifactsApi, CardBody } from './useArtifactsFeed';
import { useMenuDismiss } from './useMenuDismiss';

export const DETAIL_PANE_WIDTH = 420;

type VersionList =
  { state: 'loading' } | { state: 'ready'; versions: ChatArtifactVersionSummary[] } | { state: 'error' };

type VersionBody =
  { state: 'loading' } | { state: 'ready'; content: string; version: number } | { state: 'error'; error: string };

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
            ? { state: 'ready', content: result.version.content, version: result.version.version }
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
                {relativeAge(entry.createdAt)}
              </Typography>
            </Box>
          );
        })}
      </Box>
    );
  }
  return (
    <Stack spacing={0.75} data-testid="artifacts-place-versions">
      <SectionLabel>Versions</SectionLabel>
      {content}
    </Stack>
  );
}

function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <Typography level="body-xs" textColor="text.tertiary" sx={{ textTransform: 'uppercase', letterSpacing: '0.06em' }}>
      {children}
    </Typography>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The seven UTC day labels the bars stand for, oldest first, as `Mon`. */
function trendDayLabels(now: Date = new Date()): string[] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: 7 }, (_, index) =>
    new Date(today - (6 - index) * DAY_MS).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
  );
}

/** A bar per day of `viewsLast7Days`; an empty day keeps a hairline on the baseline. */
export function ViewBars({ values }: { values: readonly number[] }) {
  const max = Math.max(0, ...values);
  const labels = trendDayLabels();
  return (
    <Stack
      direction="row"
      alignItems="flex-end"
      spacing={0.5}
      sx={{ height: 56 }}
      aria-hidden="true"
      data-testid="artifacts-place-detail-view-bars"
    >
      {values.map((value, index) => (
        <Tooltip key={index} title={`${labels[index] ?? ''}: ${viewsLabel(value)}`} size="sm">
          <Box
            sx={{
              flex: 1,
              minHeight: 2,
              height: max === 0 ? 2 : `${Math.max(4, (value / max) * 100)}%`,
              borderRadius: 'xs',
              bgcolor: value > 0 ? 'success.solidBg' : 'neutral.outlinedBorder',
            }}
            data-testid="artifacts-place-detail-view-bar"
          />
        </Tooltip>
      ))}
    </Stack>
  );
}

function DetailRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <Stack direction="row" spacing={1.5} sx={{ minWidth: 0 }}>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ width: 84, flexShrink: 0 }}>
        {label}
      </Typography>
      <Typography level="body-sm" sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }} data-testid={testId}>
        {value}
      </Typography>
    </Stack>
  );
}

/** The side panel's content: the 7-day views and last view (live only), then the details. */
function SidePanelStats({ summary }: { summary: ChatArtifactSummary }) {
  const live = summary.live ?? null;
  return (
    <>
      {live && (
        <Stack spacing={1} data-testid="artifacts-place-detail-stats">
          <SectionLabel>Last 7 days</SectionLabel>
          <Stack direction="row" alignItems="baseline" spacing={0.75}>
            <Typography level="h4" data-testid="artifacts-place-detail-views">
              {live.viewCount.toLocaleString()}
            </Typography>
            <Typography level="body-sm" textColor="text.tertiary">
              {live.viewCount === 1 ? 'view' : 'views'}
            </Typography>
            <Typography
              level="body-xs"
              textColor="text.tertiary"
              sx={{ ml: 'auto !important' }}
              data-testid="artifacts-place-detail-week-views"
            >
              {`${live.viewsLast7Days.reduce((sum, count) => sum + count, 0).toLocaleString()} this week`}
            </Typography>
          </Stack>
          <ViewBars values={live.viewsLast7Days} />
          <DetailRow
            label="Last viewed"
            // Views counted before last-viewed was recorded have no time to show.
            value={relativeAge(live.lastViewedAt) || (live.viewCount > 0 ? 'Not recorded' : 'Not yet')}
            testId="artifacts-place-detail-last-viewed"
          />
        </Stack>
      )}
      <Stack spacing={0.75} data-testid="artifacts-place-detail-details">
        <SectionLabel>Details</SectionLabel>
        <DetailRow label="Type" value={typeLabel(summary.type)} testId="artifacts-place-detail-type" />
        <DetailRow label="Source" value={sourceLine(summary.source)} testId="artifacts-place-detail-source" />
        {live && <DetailRow label="Access" value={accessHelp(live.access)} testId="artifacts-place-live-help" />}
        <DetailRow
          label="Created"
          value={formatArtifactDate(summary.createdAt)}
          testId="artifacts-place-detail-created"
        />
        <DetailRow label="Updated" value={relativeAge(summary.updatedAt)} testId="artifacts-place-detail-updated" />
      </Stack>
    </>
  );
}

/** The header's centrepiece: the live URL, short, with Copy beside it. */
function LiveUrlBar({ target, actions }: { target: ArtifactTarget; actions: ArtifactActions }) {
  const live = target.live;
  if (!live) return null;
  return (
    <Sheet
      variant="outlined"
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        minWidth: 0,
        flex: '1 1 220px',
        borderRadius: 'md',
        pl: 1.25,
        pr: 0.5,
        py: 0.25,
        bgcolor: 'background.level1',
      }}
      data-testid="artifacts-place-live-bar"
    >
      <StatusDot access="public" pulsing size={6} />
      <Typography
        level="body-xs"
        noWrap
        title={live.url}
        sx={{ flex: 1, minWidth: 0, fontFamily: 'code', color: 'text.primary' }}
        data-testid="artifacts-place-live-url"
      >
        {shortLiveUrl(live.url)}
      </Typography>
      <Button
        size="sm"
        variant="plain"
        color="neutral"
        startDecorator={<CopyIcon />}
        aria-label="Copy live link"
        onClick={() => actions.copyLiveLink(target)}
        data-testid="artifacts-place-live-copy-btn"
      >
        Copy
      </Button>
    </Sheet>
  );
}

type PreviewWidth = 'desktop' | 'mobile';
const MOBILE_PREVIEW_WIDTH = 390;

/** Desktop / Mobile width, Source and Full screen, floating over the bottom of the preview. */
function PreviewToolbar({
  width,
  onWidth,
  source,
  onSource,
  expanded,
  onToggleExpanded,
}: {
  width: PreviewWidth;
  onWidth: (width: PreviewWidth) => void;
  source: boolean;
  onSource: (source: boolean) => void;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  // The 420px pane has no room for words; each button keeps its name and tooltip.
  const label = (text: string) =>
    expanded && (
      <Box component="span" sx={{ ml: 0.75 }}>
        {text}
      </Box>
    );
  return (
    <Sheet
      variant="outlined"
      sx={{
        position: 'absolute',
        bottom: 10,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 2,
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        p: 0.5,
        borderRadius: 'lg',
        boxShadow: 'md',
        bgcolor: 'background.surface',
        whiteSpace: 'nowrap',
      }}
      data-testid="artifacts-place-preview-toolbar"
    >
      <ToggleButtonGroup
        size="sm"
        variant="plain"
        value={width}
        onChange={(_event, value) => value && onWidth(value)}
        aria-label="Preview width"
      >
        <Button
          value="desktop"
          aria-label="Desktop width"
          title="Desktop"
          data-testid="artifacts-place-preview-desktop-btn"
        >
          <MonitorIcon />
          {label('Desktop')}
        </Button>
        <Button
          value="mobile"
          aria-label="Mobile width"
          title="Mobile"
          data-testid="artifacts-place-preview-mobile-btn"
        >
          <PhoneIcon />
          {label('Mobile')}
        </Button>
      </ToggleButtonGroup>
      <Button
        size="sm"
        variant={source ? 'soft' : 'plain'}
        color="neutral"
        aria-pressed={source}
        aria-label="Source"
        title="Source"
        onClick={() => onSource(!source)}
        data-testid="artifacts-place-preview-source-btn"
      >
        <RailCodeIcon />
        {label('Source')}
      </Button>
      <Button
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={expanded ? 'Exit full screen' : 'Full screen'}
        title={expanded ? 'Exit full screen' : 'Full screen'}
        onClick={onToggleExpanded}
        data-testid="artifacts-place-preview-fullscreen-btn"
      >
        <ExpandIcon expanded={expanded} />
        {label(expanded ? 'Exit full screen' : 'Full screen')}
      </Button>
    </Sheet>
  );
}

/**
 * The opened artifact beside the list, or filling the main area when expanded, preview first: the
 * title, the live URL with Copy as the centrepiece, Open and Share (Publish when not live), then the
 * preview with its floating toolbar, and the side panel (7-day views, last view, details,
 * versions) - to the right when expanded, stacked under a smaller preview in the 420px pane. The
 * preview is the same card the transcript draws, so an artifact is isolated the same way wherever
 * it is met. Picking a version previews that version's body; Copy and Open in chat act on what is
 * on screen, Publish always on the current body.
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
  onShowInTown,
  actions,
  settling,
  publishRequest,
  focusRequest,
  onPublished,
  onAccessChanged,
  installed,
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
  /** Absent while the Town is not offered. */
  onShowInTown?: (summary: ChatArtifactSummary) => void;
  actions: ArtifactActions;
  /**
   * True while the list is being re-read, so the live state shown may be about to change. The
   * actions that depend on it stay disabled until it lands: Delete must know whether to offer
   * taking the live page down.
   */
  settling: boolean;
  /** Asks for the publish form (Publish or Share) from outside the pane, once per `nonce`. */
  publishRequest: { id: string; nonce: number } | null;
  /** Moves the keyboard focus to the title, once per object. */
  focusRequest: { id: string } | null;
  onPublished: (result: ChatArtifactPublish) => void;
  onAccessChanged: (visibility: ChatArtifactPublishVisibility) => void;
  installed: InstalledApps;
}) {
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  // Whether the form opened as Share (manage access). Held from the opening, so publishing from it
  // (which makes the artifact live) keeps showing its outcome instead of remounting as Share.
  const [manageForm, setManageForm] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [previewWidth, setPreviewWidth] = useState<PreviewWidth>('desktop');
  const [previewRef, previewBoxWidth] = useElementWidth<HTMLDivElement>();
  const [showSource, setShowSource] = useState(false);
  // Held from the click: the version the dialog shows is the version that gets installed.
  const [installVersion, setInstallVersion] = useState<number | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const moreMenuList = useRef<HTMLDivElement>(null);
  useMenuDismiss(menuOpen, () => setMenuOpen(false), moreButton, moreMenuList);
  const installedApp = installed.apps.find(app => app.artifactId === summary.id);
  const installOffered = useInstallAvailability(
    installed,
    !installedApp && isInstallableType(summary.type) ? summary.id : null
  );
  const versions = useVersionList(api, summary.id);
  const versionBody = useVersionBody(api, summary.id, selectedVersion);

  const title = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focusRequest) title.current?.focus({ preventScroll: true });
  }, [focusRequest]);

  const handledRequest = useRef(0);
  useEffect(() => {
    if (!publishRequest || publishRequest.id !== summary.id || publishRequest.nonce === handledRequest.current) return;
    handledRequest.current = publishRequest.nonce;
    setManageForm(summary.live != null);
    setPublishOpen(true);
  }, [publishRequest, summary.id, summary.live]);

  const current: ChatArtifactView | null = body?.state === 'ready' ? body.artifact : null;
  const shown: ChatArtifactView | null =
    selectedVersion === null
      ? current
      : versionBody?.state === 'ready' && versionBody.version === selectedVersion
        ? {
            id: summary.id,
            type: summary.type,
            title: summary.title,
            content: versionBody.content,
            version: versionBody.version,
          }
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
      actions.notify('success', 'Copied the contents.');
    } catch {
      actions.notify('danger', 'Could not copy the contents.');
    }
  };

  const live = summary.live ?? null;
  const target = toTarget(summary);
  const closeMenu = () => setMenuOpen(false);
  const run = (act: () => void) => () => {
    closeMenu();
    act();
  };
  const togglePublish = () => {
    setManageForm(live !== null);
    setPublishOpen(open => !open);
  };

  const shownVersion = shown?.version;
  const openInstalled = async (appId: string) => {
    const failure = installed.api ? await openApp(installed.api, appId) : null;
    if (failure !== null) actions.notify('danger', failure);
  };
  let appItem: ReactNode = null;
  if (installedApp) {
    appItem = (
      <MenuItem
        disabled={!installedApp.runnable}
        onClick={run(() => void openInstalled(installedApp.appId))}
        data-testid="artifacts-place-open-app-btn"
      >
        <ListItemDecorator />
        Open app
      </MenuItem>
    );
  } else if (installOffered) {
    appItem = (
      <MenuItem
        disabled={shownVersion === undefined || settling}
        onClick={run(() => {
          if (shownVersion !== undefined) setInstallVersion(shownVersion);
        })}
        data-testid="artifacts-place-install-app-btn"
      >
        <ListItemDecorator />
        {'Install as app\u2026'}
      </MenuItem>
    );
  }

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
        data-testid="artifacts-place-detail-more-btn"
      >
        <MoreIcon />
      </IconButton>
      <Menu
        open={menuOpen}
        ref={moreMenuList}
        anchorEl={moreButton.current}
        placement="bottom-end"
        size="sm"
        sx={{ minWidth: 210, zIndex: 1300 }}
        data-testid="artifacts-place-detail-menu"
      >
        <MenuItem disabled={!shown} onClick={run(() => void copyContent())} data-testid="artifacts-place-copy-btn">
          <ListItemDecorator>
            <CopyIcon />
          </ListItemDecorator>
          Copy contents
        </MenuItem>
        <MenuItem
          disabled={!webUrl}
          onClick={run(() => webUrl && void window.b4m.shell.openExternal(webUrl))}
          data-testid="artifacts-place-open-on-web-btn"
        >
          <ListItemDecorator>
            <ExternalLinkIcon />
          </ListItemDecorator>
          Open on web
        </MenuItem>
        {onShowInTown && (
          <MenuItem onClick={run(() => onShowInTown(summary))} data-testid="artifacts-place-show-in-town-btn">
            <ListItemDecorator>
              <RailTownIcon />
            </ListItemDecorator>
            Show in Town
          </MenuItem>
        )}
        <MenuItem onClick={run(() => actions.requestRename(target))} data-testid="artifacts-place-menu-rename">
          <ListItemDecorator>
            <PenIcon />
          </ListItemDecorator>
          Rename
        </MenuItem>
        {appItem}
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
            <ListItemDecorator>
              <CloseIcon />
            </ListItemDecorator>
            {'Unpublish\u2026'}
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
          Delete
        </MenuItem>
      </Menu>
    </>
  );

  const actionRow = (
    <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" data-testid="artifacts-place-detail-actions">
      {live && (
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
      )}
      <Button
        size="sm"
        variant="solid"
        color="primary"
        startDecorator={live ? <UsersIcon /> : <GlobeIcon />}
        disabled={!current || settling}
        aria-expanded={publishOpen}
        onClick={togglePublish}
        data-testid="artifacts-place-publish-btn"
      >
        {live ? 'Share' : 'Publish'}
      </Button>
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        disabled={!shown}
        onClick={() => shown && onOpenInChat(shown, summary)}
        data-testid="artifacts-place-open-in-chat-btn"
      >
        Open in chat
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

  let previewBody: ReactNode;
  if (shown && showSource) {
    previewBody = (
      <Typography
        component="pre"
        level="body-xs"
        fontFamily="code"
        sx={{ m: 0, p: 1.5, pb: 7, height: '100%', overflow: 'auto', whiteSpace: 'pre', ...thinScrollbarSx }}
        data-testid="artifacts-place-detail-source-view"
      >
        {shown.content}
      </Typography>
    );
  } else if (shown) {
    previewBody = (
      <ArtifactCard
        key={`${summary.id}:${selectedVersion ?? 'current'}`}
        artifact={shown}
        fill
        showPublish={false}
        showFooter={false}
      />
    );
  } else if (shownError) {
    previewBody = (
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
    previewBody = (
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

  // The side pane is phone-sized, so `Desktop` lays a page out at a desktop width and scales it down.
  const pageScale =
    !expanded && previewWidth === 'desktop' && !showSource && shown?.type === 'html' && previewBoxWidth
      ? Math.min(1, previewBoxWidth / PAGE_WIDTH)
      : 1;
  const preview = (
    <Box
      ref={previewRef}
      sx={{
        position: 'relative',
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        justifyContent: 'center',
        borderRadius: 'lg',
        border: '1px solid',
        borderColor: 'divider',
        overflow: 'hidden',
        bgcolor: 'background.level1',
      }}
      data-testid="artifacts-place-detail-preview"
      data-width={previewWidth}
    >
      <Box
        sx={{
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          ...(pageScale < 1
            ? {
                position: 'absolute',
                top: 0,
                left: 0,
                width: PAGE_WIDTH,
                height: `${100 / pageScale}%`,
                transform: `scale(${pageScale})`,
                transformOrigin: 'top left',
              }
            : {
                width: previewWidth === 'mobile' ? MOBILE_PREVIEW_WIDTH : '100%',
                maxWidth: '100%',
                transition: 'width 200ms ease',
              }),
        }}
        data-testid="artifacts-place-detail-preview-page"
      >
        {previewBody}
      </Box>
      {shown && (
        <PreviewToolbar
          width={previewWidth}
          onWidth={setPreviewWidth}
          source={showSource}
          onSource={setShowSource}
          expanded={expanded}
          onToggleExpanded={onToggleExpanded}
        />
      )}
    </Box>
  );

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
  const installDialog = installVersion !== null && installed.api && (
    <InstallAppDialog
      api={installed.api}
      artifactId={summary.id}
      version={installVersion}
      title={summary.title}
      onClose={() => setInstallVersion(null)}
    />
  );
  const sidePanel = (
    <>
      {publish}
      <SidePanelStats summary={summary} />
      <VersionsList
        list={versions}
        current={summary.currentVersion}
        selected={selectedVersion}
        onSelect={setSelectedVersion}
      />
    </>
  );

  const header = (
    <Stack spacing={1} sx={{ minWidth: 0 }}>
      <Stack direction="row" spacing={1} alignItems="flex-start" sx={{ minWidth: 0 }}>
        <Stack direction="row" spacing={1.25} alignItems="center" sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            ref={title}
            tabIndex={-1}
            level="title-lg"
            noWrap
            title={summary.title}
            sx={{ outline: 'none' }}
            data-testid="artifacts-place-detail-title"
          >
            {summary.title}
          </Typography>
          <Box sx={{ flexShrink: 0 }}>
            <AccessStatus live={live} testId="artifacts-place-detail-status" />
          </Box>
        </Stack>
        {headerButtons}
      </Stack>
      <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="artifacts-place-detail-meta">
        {[
          `v${summary.currentVersion ?? 1}`,
          live && viewsLabel(live.viewCount),
          relativeAge(summary.updatedAt) && `Updated ${relativeAge(summary.updatedAt)}`,
        ]
          .filter(Boolean)
          .join(' \u00b7 ')}
      </Typography>
      <Stack direction="row" alignItems="center" useFlexGap flexWrap="wrap" spacing={0.75} sx={{ minWidth: 0 }}>
        <LiveUrlBar target={target} actions={actions} />
        {actionRow}
      </Stack>
    </Stack>
  );

  if (expanded) {
    return (
      <Stack sx={{ flex: 1, minWidth: 0, minHeight: 0 }} data-testid="artifacts-place-detail" data-expanded="true">
        <Box sx={{ px: 2, py: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>{header}</Box>
        <Stack direction="row" spacing={2} sx={{ flex: 1, minHeight: 0, p: 2 }}>
          <Stack sx={{ flex: 1, minWidth: 0, minHeight: 0 }}>{preview}</Stack>
          <Stack spacing={2} sx={{ width: 320, flexShrink: 0, overflowY: 'auto', ...thinScrollbarSx }}>
            {sidePanel}
          </Stack>
        </Stack>
        {installDialog}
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
      <Box sx={{ px: 2, pt: 1.5, pb: 1.25 }}>{header}</Box>
      <Stack spacing={2} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 2, pb: 2, ...thinScrollbarSx }}>
        <Box sx={{ height: 240, flexShrink: 0, display: 'flex', flexDirection: 'column' }}>{preview}</Box>
        {sidePanel}
      </Stack>
      {installDialog}
    </Stack>
  );
}
