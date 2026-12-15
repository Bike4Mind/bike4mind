import { memo, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import type { AuthState } from '@shared/auth';
import type {
  ChatArtifactAccessLevel,
  ChatArtifactCounts,
  ChatArtifactFacets,
  ChatArtifactLive,
  ChatArtifactLiveStatus,
  ChatArtifactPublish,
  ChatArtifactPublishVisibility,
  ChatArtifactSortBy,
  ChatArtifactSummary,
  ChatArtifactView,
} from '@shared/chat';
import { ArtifactThumbnail, useNearViewport } from '../ArtifactThumbnail';
import {
  ARTIFACT_FILTER_TYPES,
  ARTIFACT_ORIGINS,
  ARTIFACT_SORTS,
  type ArtifactOriginFilter,
  avatarColors,
  initialOf,
  originLabel,
  relativeDate,
  typeLabel,
} from '../artifactLibrary';
import { PanelLeftIcon, ReloadIcon, SearchIcon } from '../icons';
import { thinScrollbarSx } from '../layout';
import { isMac } from '../platform';
import { ArtifactDetailPane } from './ArtifactDetailPane';
import { ArtifactCardMenu } from './ArtifactMenu';
import { ACCESS_FILTERS, ACCESS_META, ArtifactStatusBadge, STATUS_FILTERS } from './artifactLive';
import { toTarget, useArtifactActions, type ArtifactActions } from './useArtifactActions';
import { type ArtifactsApi, type CardBody, useArtifactBodies, useArtifactsFeed } from './useArtifactsFeed';

const SEARCH_DEBOUNCE_MS = 300;

/** The place's filters, held by the shell because the sidebar and the main pane are siblings. */
export interface ArtifactsFilter {
  origin: ArtifactOriginFilter;
  /** Null is "All types". */
  type: string | null;
  /** "all" is every artifact; otherwise live or not published. */
  status: 'all' | ChatArtifactLiveStatus;
  /** Null is any access. An access level only exists on a live page. */
  access: ChatArtifactAccessLevel | null;
}

export const DEFAULT_ARTIFACTS_FILTER: ArtifactsFilter = { origin: 'all', type: null, status: 'all', access: null };

const isFiltered = (filter: ArtifactsFilter) =>
  filter.origin !== 'all' || filter.type !== null || filter.status !== 'all' || filter.access !== null;

/** Mod+Shift+E expands or collapses the opened artifact; Escape steps back out. */
export function isArtifactExpandShortcut(
  event: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac = isMac
): boolean {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && event.shiftKey && !event.altKey && event.code === 'KeyE';
}

function FilterRow({
  label,
  count,
  selected,
  onClick,
  testId,
}: {
  label: string;
  count?: number;
  selected: boolean;
  onClick: () => void;
  testId: string;
}) {
  return (
    <Box
      component="button"
      type="button"
      onClick={onClick}
      aria-current={selected ? 'true' : undefined}
      data-testid={testId}
      sx={theme => ({
        all: 'unset',
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        width: '100%',
        gap: 1,
        px: 1,
        py: 0.625,
        borderRadius: 'sm',
        cursor: 'pointer',
        color: selected ? 'text.primary' : 'text.secondary',
        fontWeight: selected ? 'md' : undefined,
        // softBg matches the sidebar's level1 surface in the light theme, so the active row needs the darker step.
        bgcolor: selected ? 'neutral.softActiveBg' : undefined,
        '&:hover': { bgcolor: selected ? 'neutral.softActiveBg' : 'neutral.plainHoverBg', color: 'text.primary' },
        [theme.focus.selector]: theme.focus.default,
      })}
    >
      <Typography level="body-sm" textColor="inherit" sx={{ flex: 1, minWidth: 0 }} noWrap>
        {label}
      </Typography>
      {count !== undefined && (
        <Typography level="body-xs" textColor="text.tertiary" data-testid={`${testId}-count`}>
          {count}
        </Typography>
      )}
    </Box>
  );
}

function statusCount(facets: ChatArtifactFacets, status: ArtifactsFilter['status']): number {
  if (status === 'live') return facets.live;
  if (status === 'notPublished') return facets.notPublished;
  return facets.all;
}

const SectionLabel = ({ children }: { children: ReactNode }) => (
  <Typography
    level="body-xs"
    textColor="text.tertiary"
    sx={{ px: 1, pt: 1, pb: 0.25, textTransform: 'uppercase', letterSpacing: '0.05em' }}
  >
    {children}
  </Typography>
);

/**
 * The Artifacts place's sidebar: status, access, origin and type filters. Status and Access
 * counts are the list's own `facets` (they follow the search and the origin and type filters);
 * origin and type counts are one-row reads (see ArtifactLibrary.counts), since the server has no
 * group-by. A count that has not arrived is left off rather than shown as zero.
 */
export function ArtifactsSidebar({
  width,
  filter,
  counts,
  facets = null,
  onChange,
  onToggleCollapsed,
}: {
  width: number;
  filter: ArtifactsFilter;
  counts: ChatArtifactCounts | null;
  facets?: ChatArtifactFacets | null;
  onChange: (filter: ArtifactsFilter) => void;
  onToggleCollapsed: () => void;
}) {
  return (
    <Stack
      sx={{
        width,
        flexShrink: 0,
        borderRight: '1px solid',
        borderColor: 'divider',
        bgcolor: 'background.level1',
        height: '100%',
      }}
      data-testid="artifacts-sidebar"
    >
      <Stack direction="row" sx={{ alignItems: 'center', gap: 0.5, px: 1.5, pt: 1.5, pb: 1 }}>
        <Typography level="title-sm" sx={{ flex: 1, pl: 0.5 }} data-testid="sidebar-place-title">
          Artifacts
        </Typography>
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label="Hide sidebar"
          onClick={onToggleCollapsed}
          data-testid="sidebar-toggle-btn"
        >
          <PanelLeftIcon />
        </IconButton>
      </Stack>
      <Stack spacing={0.25} sx={{ px: 1, pb: 1, overflowY: 'auto', ...thinScrollbarSx }}>
        <SectionLabel>Status</SectionLabel>
        {STATUS_FILTERS.map(entry => (
          <FilterRow
            key={entry.value}
            label={entry.label}
            count={facets ? statusCount(facets, entry.value) : undefined}
            selected={filter.status === entry.value}
            onClick={() =>
              onChange({
                ...filter,
                status: entry.value,
                access: entry.value === 'notPublished' ? null : filter.access,
              })
            }
            testId={`artifacts-place-status-${entry.value}-btn`}
          />
        ))}
        <SectionLabel>Access</SectionLabel>
        {ACCESS_FILTERS.map(level => {
          const count = facets?.byAccess[level];
          // A level nobody has is noise, but never hide the one that is applied.
          if (count === 0 && filter.access !== level) return null;
          return (
            <FilterRow
              key={level}
              label={ACCESS_META[level].label}
              count={count}
              selected={filter.access === level}
              onClick={() => onChange({ ...filter, access: filter.access === level ? null : level, status: 'all' })}
              testId={`artifacts-place-access-${level}-btn`}
            />
          );
        })}
        <SectionLabel>Origin</SectionLabel>
        {ARTIFACT_ORIGINS.map(entry => (
          <FilterRow
            key={entry.value}
            label={entry.label}
            count={counts ? counts[entry.value] : undefined}
            selected={filter.origin === entry.value}
            onClick={() => onChange({ ...filter, origin: entry.value })}
            testId={`artifacts-place-origin-${entry.value}-btn`}
          />
        ))}
        <SectionLabel>Type</SectionLabel>
        <FilterRow
          label="All types"
          selected={filter.type === null}
          onClick={() => onChange({ ...filter, type: null })}
          testId="artifacts-place-type-all-btn"
        />
        {ARTIFACT_FILTER_TYPES.map(type => (
          <FilterRow
            key={type}
            label={typeLabel(type)}
            count={counts?.types?.[type]}
            selected={filter.type === type}
            onClick={() => onChange({ ...filter, type })}
            testId={`artifacts-place-type-${type}-btn`}
          />
        ))}
      </Stack>
    </Stack>
  );
}

function CenteredState({
  title,
  body,
  action,
  testId,
}: {
  title: string;
  body?: string;
  action?: ReactNode;
  testId: string;
}) {
  return (
    <Stack
      spacing={0.75}
      sx={{ maxWidth: 420, mx: 'auto', mt: 12, px: 2, textAlign: 'center', alignItems: 'center' }}
      data-testid={testId}
    >
      <Typography level="title-md">{title}</Typography>
      {body && (
        <Typography level="body-sm" textColor="text.tertiary">
          {body}
        </Typography>
      )}
      {action && <Box sx={{ pt: 1 }}>{action}</Box>}
    </Stack>
  );
}

interface ArtifactTileProps {
  summary: ChatArtifactSummary;
  body: CardBody | undefined;
  selected: boolean;
  mode: 'light' | 'dark';
  actions: ArtifactActions;
  onSelect: (summary: ChatArtifactSummary) => void;
  onExpand: (summary: ChatArtifactSummary) => void;
  onOpenInChat: (summary: ChatArtifactSummary) => void;
  /** Opens the pane on this card with its Publish (or Manage access) form showing. */
  onPublish: (summary: ChatArtifactSummary) => void;
  onNear: (id: string, near: boolean) => void;
  scroller: RefObject<HTMLDivElement | null>;
}

/**
 * One artifact as a card: a thumbnail of the thing itself over its title, tags and age. Memoized
 * because a keystroke in the search re-renders the place, and an unchanged card has nothing new
 * to draw.
 */
const ArtifactTile = memo(function ArtifactTile({
  summary,
  body,
  selected,
  mode,
  actions,
  onSelect,
  onExpand,
  onOpenInChat,
  onPublish,
  onNear,
  scroller,
}: ArtifactTileProps) {
  const root = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const target = toTarget(summary);
  const live = target.live !== null;
  const near = useNearViewport(root, scroller);
  const avatar = avatarColors(summary.id, mode);
  const age = relativeDate(summary.updatedAt);

  useEffect(() => {
    onNear(summary.id, near);
  }, [near, onNear, summary.id]);
  useEffect(() => () => onNear(summary.id, false), [onNear, summary.id]);

  // A page preview is a live document, so it only runs near the viewport; a picture or a snippet
  // costs nothing to keep once drawn.
  const thumbnail = body?.state === 'ready' && (near || body.artifact.type !== 'html') ? body.artifact : null;

  return (
    <Box
      // Shift+F10 and the context-menu key reach here as `contextmenu`, on the focused card.
      onContextMenu={event => {
        event.preventDefault();
        setMenuOpen(true);
      }}
      sx={{
        position: 'relative',
        minWidth: 0,
        display: 'flex',
        '&:hover .artifacts-place-card-more, &:focus-within .artifacts-place-card-more': { opacity: 1 },
      }}
    >
      <Box
        component="button"
        type="button"
        ref={root}
        onClick={() => onSelect(summary)}
        onDoubleClick={() => onExpand(summary)}
        aria-pressed={selected}
        data-testid="artifacts-place-card"
        data-artifact-id={summary.id}
        sx={theme => ({
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          p: 0,
          m: 0,
          textAlign: 'left',
          font: 'inherit',
          color: 'inherit',
          cursor: 'pointer',
          overflow: 'hidden',
          borderRadius: 'md',
          border: '1px solid',
          borderColor: selected ? 'primary.outlinedBorder' : 'neutral.outlinedBorder',
          boxShadow: selected ? `0 0 0 1px ${theme.vars.palette.primary.outlinedBorder}` : undefined,
          bgcolor: 'background.surface',
          transition: 'border-color 120ms',
          '&:hover': { borderColor: selected ? 'primary.outlinedBorder' : 'neutral.outlinedHoverBorder' },
          [theme.focus.selector]: theme.focus.default,
        })}
      >
        <Box
          aria-hidden="true"
          sx={{
            position: 'relative',
            width: '100%',
            aspectRatio: '16 / 10',
            overflow: 'hidden',
            bgcolor: 'background.level1',
            borderBottom: '1px solid',
            borderColor: 'divider',
          }}
          data-testid="artifacts-place-card-thumb"
          data-state={thumbnail ? 'ready' : (body?.state ?? 'idle')}
        >
          {thumbnail ? (
            <ArtifactThumbnail artifact={thumbnail} mode={mode} />
          ) : (
            <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>
              <Box
                sx={{
                  width: 40,
                  height: 40,
                  borderRadius: 'md',
                  display: 'grid',
                  placeItems: 'center',
                  bgcolor: avatar.background,
                  color: avatar.color,
                  fontSize: 17,
                  fontWeight: 600,
                  userSelect: 'none',
                }}
              >
                {initialOf(summary.title)}
              </Box>
            </Box>
          )}
          <Box sx={{ position: 'absolute', top: 6, left: 6 }}>
            <ArtifactStatusBadge live={summary.live} testId="artifacts-place-card-status" />
          </Box>
        </Box>
        <Box sx={{ px: 1.25, pt: 1, pb: 1.25, minWidth: 0, width: '100%' }}>
          <Typography level="title-sm" noWrap title={summary.title} data-testid="artifacts-place-card-title">
            {summary.title}
          </Typography>
          <Stack direction="row" spacing={0.75} alignItems="center" sx={{ mt: 0.5, minWidth: 0 }}>
            <Chip size="sm" variant="soft" color="neutral" data-testid="artifacts-place-card-type">
              {typeLabel(summary.type)}
            </Chip>
            <Chip
              size="sm"
              variant="soft"
              color={summary.origin === 'desktop' ? 'primary' : 'success'}
              data-testid="artifacts-place-card-origin"
            >
              {originLabel(summary.origin)}
            </Chip>
            {age && (
              <Typography level="body-xs" textColor="text.tertiary" noWrap>
                {age}
              </Typography>
            )}
          </Stack>
        </Box>
      </Box>
      <ArtifactCardMenu
        open={menuOpen}
        onOpenChange={setMenuOpen}
        title={summary.title}
        selected={selected}
        live={live}
        handlers={{
          openInChat: () => onOpenInChat(summary),
          copyLiveLink: () => actions.copyLiveLink(target),
          openLivePage: () => actions.openLivePage(target),
          publishOrManage: () => onPublish(summary),
          rename: () => actions.requestRename(target),
          download: () => actions.download(target),
          unpublish: () => actions.requestUnpublish(target),
          delete: () => actions.requestDelete(target),
        }}
      />
    </Box>
  );
});

type Selection = { summary: ChatArtifactSummary; expanded: boolean } | null;

/**
 * The Artifacts place's main pane: every artifact the account owns, from Desktop and the web, as
 * a paged card grid with search and sort. Selecting a card opens it in a pane beside the grid;
 * expanding (the pane's button, a double-click, or Mod+Shift+E) gives it the whole main area.
 * Escape steps back one level: expanded to split, split to closed.
 */
export function ArtifactsMain({
  auth,
  filter,
  accountKey,
  reload,
  onRefresh,
  onClearFilters,
  onFacets,
  api = window.b4m.chat,
  onOpenInChat,
}: {
  /** The shell's auth state, so the place and the rest of the window agree on who is signed in. */
  auth: AuthState | null | undefined;
  filter: ArtifactsFilter;
  /** Changes when the signed-in account does, which drops every loaded page and the selection. */
  accountKey: string;
  /** Bumped by the shell to re-read the list and the sidebar counts together. */
  reload: number;
  onRefresh: () => void;
  /** Resets every filter, for the empty state's Clear filters. */
  onClearFilters: () => void;
  /** Reports the list's Status and Access counts to the sidebar, which sits beside this pane. */
  onFacets: (facets: ChatArtifactFacets | null) => void;
  api?: ArtifactsApi;
  onOpenInChat: (artifact: ChatArtifactView, summary: ChatArtifactSummary) => void;
}) {
  const signedIn = auth?.status === 'signed-in';
  const mode = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<ChatArtifactSortBy>('updatedAt');
  const [selection, setSelection] = useState<Selection>(null);
  const [publishRequest, setPublishRequest] = useState<{ id: string; nonce: number } | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const feed = useArtifactsFeed(
    {
      search,
      sortBy,
      origin: filter.origin,
      type: filter.type,
      liveStatus: filter.status === 'all' ? null : filter.status,
      access: filter.access,
    },
    accountKey,
    reload,
    signedIn,
    api
  );
  const { bodies, near, now, reset } = useArtifactBodies(api);

  useEffect(() => {
    onFacets(feed.facets);
  }, [feed.facets, onFacets]);

  useEffect(() => {
    reset();
  }, [reset, accountKey, reload]);
  useEffect(() => {
    setSelection(null);
  }, [accountKey]);
  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
  }, [filter.origin, filter.type, filter.status, filter.access, search, sortBy]);

  const select = useCallback(
    (summary: ChatArtifactSummary) => {
      setPublishRequest(null);
      setSelection(current => ({ summary, expanded: current?.summary.id === summary.id ? current.expanded : false }));
      now(summary.id);
    },
    [now]
  );
  const expand = useCallback(
    (summary: ChatArtifactSummary) => {
      setSelection({ summary, expanded: true });
      now(summary.id);
    },
    [now]
  );
  const toggleExpanded = useCallback(
    () => setSelection(current => current && { ...current, expanded: !current.expanded }),
    []
  );
  const close = useCallback(() => {
    setPublishRequest(null);
    setSelection(null);
  }, []);

  // The pane shows the freshest row the list has; a row the list no longer returns (an unpublish
  // under the Live filter) keeps the last one, patched by the action that changed it.
  const selectedId = selection?.summary.id ?? null;
  const freshest = selection && feed.items.find(item => item.id === selection.summary.id);
  const selectedLive = (freshest ?? selection?.summary)?.live ?? null;
  const { patchItem } = feed;
  const patchSummary = useCallback(
    (id: string, patch: Partial<ChatArtifactSummary>) => {
      patchItem(id, patch);
      setSelection(current =>
        current && current.summary.id === id ? { ...current, summary: { ...current.summary, ...patch } } : current
      );
    },
    [patchItem]
  );
  const { actions, overlay } = useArtifactActions({
    api,
    onPatched: patchSummary,
    onChanged: onRefresh,
    onDeleted: id => setSelection(current => (current?.summary.id === id ? null : current)),
  });
  const onPublished = useCallback(
    (result: ChatArtifactPublish) => {
      if (result.status !== 'published' || !result.url || !result.visibility) return;
      const { url, visibility } = result;
      if (!selectedId) return;
      const previous = selectedLive;
      const live: ChatArtifactLive = {
        // The refresh below carries the real id; a page only just published has none yet.
        publicId: previous?.publicId ?? '',
        url,
        visibility,
        access: visibility,
        gateKind: null,
        viewCount: previous?.viewCount ?? 0,
        liveCount: previous?.liveCount ?? 1,
        ...(result.publishedAt ? { publishedAt: result.publishedAt } : {}),
      };
      patchSummary(selectedId, { live });
      onRefresh();
    },
    [onRefresh, patchSummary, selectedId, selectedLive]
  );

  const onAccessChanged = useCallback(
    (visibility: ChatArtifactPublishVisibility) => {
      if (!selectedId || !selectedLive) return;
      patchSummary(selectedId, { live: { ...selectedLive, visibility, access: visibility, gateKind: null } });
      onRefresh();
    },
    [onRefresh, patchSummary, selectedId, selectedLive]
  );

  const openFromCard = useCallback(
    async (summary: ChatArtifactSummary) => {
      const cached = bodies[summary.id];
      if (cached?.state === 'ready') return onOpenInChat(cached.artifact, summary);
      const result = await api.readArtifact(summary.id).catch(() => ({ artifact: undefined, error: undefined }));
      if (result.artifact) onOpenInChat(result.artifact, summary);
      else actions.notify('danger', result.error ?? 'Could not load this artifact.');
    },
    [api, bodies, onOpenInChat, actions]
  );
  const publishFromCard = useCallback(
    (summary: ChatArtifactSummary) => {
      setSelection(current => ({ summary, expanded: current?.summary.id === summary.id ? current.expanded : false }));
      now(summary.id);
      setPublishRequest(request => ({ id: summary.id, nonce: (request?.nonce ?? 0) + 1 }));
    },
    [now]
  );

  const expanded = selection?.expanded ?? false;
  useEffect(() => {
    if (selectedId === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isArtifactExpandShortcut(event)) {
        event.preventDefault();
        toggleExpanded();
        return;
      }
      if (event.key !== 'Escape') return;
      // An open listbox (the sort select) or a dialog takes its own Escape.
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[role="listbox"], [role="menu"], [role="dialog"], [role="alertdialog"], [aria-expanded="true"][aria-haspopup="menu"]'
        )
      )
        return;
      event.preventDefault();
      if (expanded) toggleExpanded();
      else close();
    };
    // Capture phase: a menu closes itself on this same key press, so its button must be seen still open.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selectedId, expanded, toggleExpanded, close]);

  const webBase = signedIn ? auth.environment.url : undefined;
  const webUrl =
    selection && webBase
      ? `${webBase.replace(/\/+$/, '')}/artifacts/${encodeURIComponent(selection.summary.id)}`
      : null;

  const detail = selection && (
    <ArtifactDetailPane
      key={selection.summary.id}
      summary={freshest ?? selection.summary}
      actions={actions}
      settling={feed.initial || feed.loading}
      publishRequest={publishRequest}
      onPublished={onPublished}
      onAccessChanged={onAccessChanged}
      body={bodies[selection.summary.id]}
      expanded={selection.expanded}
      api={api}
      webUrl={webUrl}
      onRetry={() => now(selection.summary.id)}
      onToggleExpanded={toggleExpanded}
      onClose={close}
      onOpenInChat={onOpenInChat}
    />
  );

  if (!signedIn) {
    return (
      <Stack sx={{ flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'background.surface' }} data-testid="artifacts-place">
        {auth && (
          <CenteredState
            title="Sign in to see your artifacts"
            body="Artifacts you make on Desktop and on the web are stored with your Bike4Mind account."
            action={
              <Button
                size="sm"
                variant="solid"
                color="primary"
                onClick={() => void window.b4m.auth.signIn()}
                data-testid="artifacts-place-sign-in-btn"
              >
                Sign in
              </Button>
            }
            testId="artifacts-place-signed-out"
          />
        )}
      </Stack>
    );
  }

  const filtering = Boolean(search.trim()) || isFiltered(filter);
  let content: ReactNode;
  if (feed.items.length === 0 && feed.error) {
    content = (
      <CenteredState
        title="Could not load your artifacts"
        body={feed.error}
        action={
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={feed.retry}
            data-testid="artifacts-place-retry-btn"
          >
            Try again
          </Button>
        }
        testId="artifacts-place-error"
      />
    );
  } else if (feed.items.length === 0 && (feed.initial || feed.loading)) {
    content = (
      <Stack alignItems="center" sx={{ mt: 12 }} data-testid="artifacts-place-loading">
        <CircularProgress size="sm" />
      </Stack>
    );
  } else if (feed.items.length === 0 && !feed.hasMore) {
    content = filtering ? (
      <CenteredState
        title="Nothing matches"
        body={
          filter.status === 'live' || filter.access !== null
            ? 'No live artifacts match these filters.'
            : 'No artifacts match these filters.'
        }
        action={
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => {
              setSearchInput('');
              setSearch('');
              onClearFilters();
            }}
            data-testid="artifacts-place-clear-filters-btn"
          >
            Clear filters
          </Button>
        }
        testId="artifacts-place-no-matches"
      />
    ) : (
      <CenteredState
        title="No artifacts yet"
        body="Ask for a page, a diagram or a file in a chat, on Desktop or the web, and it will appear here."
        testId="artifacts-place-empty"
      />
    );
  } else {
    // Can start empty with more to fetch: against a server without `excludeTags`, the Web filter
    // may drop a whole page of desktop rows (see ArtifactLibrary.list).
    const remaining = Math.max(0, feed.total - feed.items.length);
    content = (
      <Stack spacing={2}>
        <Box
          sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 1.5 }}
          data-testid="artifacts-place-grid"
        >
          {feed.items.map(summary => (
            <ArtifactTile
              key={summary.id}
              summary={summary}
              body={bodies[summary.id]}
              selected={summary.id === selectedId}
              mode={mode}
              actions={actions}
              onSelect={select}
              onExpand={expand}
              onOpenInChat={openFromCard}
              onPublish={publishFromCard}
              onNear={near}
              scroller={scroller}
            />
          ))}
        </Box>
        {feed.error && (
          <Typography level="body-sm" color="danger" textAlign="center" data-testid="artifacts-place-page-error">
            {feed.error}
          </Typography>
        )}
        {feed.hasMore && (
          <Box sx={{ textAlign: 'center' }}>
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              loading={feed.loading}
              onClick={feed.error ? feed.retry : feed.loadMore}
              data-testid="artifacts-place-load-more-btn"
            >
              {feed.error ? 'Try again' : remaining > 0 ? `Load more (${remaining} left)` : 'Load more'}
            </Button>
          </Box>
        )}
      </Stack>
    );
  }

  return (
    <Stack
      direction="row"
      sx={{ flex: 1, minWidth: 0, minHeight: 0, bgcolor: 'background.surface' }}
      data-testid="artifacts-place"
    >
      {/* Hidden rather than unmounted while expanded, so collapsing keeps the scroll and the
          thumbnails already drawn. */}
      <Stack
        sx={{ flex: 1, minWidth: 0, minHeight: 0, display: expanded ? 'none' : 'flex' }}
        data-testid="artifacts-place-browse"
      >
        <Stack
          direction="row"
          alignItems="center"
          spacing={1}
          sx={{ px: 2, py: 1.25, borderBottom: '1px solid', borderColor: 'divider' }}
          data-testid="artifacts-place-toolbar"
        >
          <Input
            size="sm"
            value={searchInput}
            onChange={event => setSearchInput(event.target.value)}
            placeholder="Search artifacts..."
            startDecorator={<SearchIcon />}
            slotProps={{ input: { 'data-testid': 'artifacts-place-search-input', 'aria-label': 'Search artifacts' } }}
            sx={{ flex: 1, minWidth: 0 }}
          />
          <Select
            size="sm"
            value={sortBy}
            onChange={(_event, value) => value && setSortBy(value)}
            aria-label="Sort artifacts"
            slotProps={{ button: { 'data-testid': 'artifacts-place-sort-select' } }}
            sx={{ minWidth: 160 }}
          >
            {ARTIFACT_SORTS.map(option => (
              <Option
                key={option.value}
                value={option.value}
                data-testid={`artifacts-place-sort-${option.value}-option`}
              >
                {option.label}
              </Option>
            ))}
          </Select>
          <IconButton
            size="sm"
            variant="outlined"
            color="neutral"
            aria-label="Refresh"
            disabled={feed.loading}
            onClick={onRefresh}
            data-testid="artifacts-place-refresh-btn"
          >
            <ReloadIcon />
          </IconButton>
        </Stack>
        <Box ref={scroller} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 2, py: 2, ...thinScrollbarSx }}>
          {content}
        </Box>
      </Stack>
      {detail}
      {overlay}
    </Stack>
  );
}
