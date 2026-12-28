import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import ToggleButtonGroup from '@mui/joy/ToggleButtonGroup';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import { ARTIFACT_VIEW_TREND_DAYS } from '@bike4mind/common';
import type { AuthState } from '@shared/auth';
import type {
  ChatArtifactLive,
  ChatArtifactPublish,
  ChatArtifactPublishVisibility,
  ChatArtifactSortBy,
  ChatArtifactSummary,
  ChatArtifactView,
} from '@shared/chat';
import { ARTIFACT_SORTS } from '../artifactLibrary';
import { GridIcon, ListIcon, ReloadIcon, SearchIcon } from '../icons';
import { thinScrollbarSx } from '../layout';
import { isMac } from '../platform';
import { ArtifactDetailPane } from './ArtifactDetailPane';
import { ArtifactGalleryCard, GALLERY_COLUMNS, GallerySkeletonCard } from './ArtifactGalleryCard';
import type { ArtifactItemProps } from './artifactItem';
import { ArtifactRow, GroupHeading, ListSkeletonRow, TableHeader, tableContainerSx } from './ArtifactListRow';
import { ArtifactThumbnailContext, isDrawable, useThumbnailLoader } from './ArtifactPreview';
import { DEFAULT_ARTIFACTS_FILTER, isFiltered, originOf, type ArtifactsFilter } from './artifactsFilter';
import { FilterPopover } from './FilterPopover';
import { InstalledAppsList } from './InstalledAppsList';
import { useInstalledApps, type InstalledAppsApi } from './installedApps';
import { PeekCard, usePeek } from './PeekCard';
import { StatusSegments, type StatusFilter } from './StatusSegments';
import { useArtifactActions } from './useArtifactActions';
import { type ArtifactsApi, useArtifactBodies, useArtifactCounts, useArtifactsFeed } from './useArtifactsFeed';

export { DEFAULT_ARTIFACTS_FILTER, type ArtifactsFilter } from './artifactsFilter';

const SEARCH_DEBOUNCE_MS = 300;
const SKELETON_COUNT = 6;

export const VIEW_STORAGE_KEY = 'artifacts-place-view';
export type ArtifactsView = 'list' | 'grid';

/** The stored choice sticks; anyone who has not picked yet starts on the gallery. */
export function readView(): ArtifactsView {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

/** Mod+Shift+E expands or collapses the opened artifact; Escape steps back out. */
export function isArtifactExpandShortcut(
  event: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac = isMac
): boolean {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && event.shiftKey && !event.altKey && event.code === 'KeyE';
}

/** `/` focuses the search, unless the user is already typing somewhere. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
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

function TableFrame({ children, testId }: { children: ReactNode; testId: string }) {
  return (
    <Box
      role="table"
      aria-label="Artifacts"
      data-testid={testId}
      sx={{ ...tableContainerSx, border: '1px solid', borderColor: 'divider', borderRadius: 'lg', overflow: 'hidden' }}
    >
      {children}
    </Box>
  );
}

type Selection = { summary: ChatArtifactSummary; expanded: boolean } | null;

/**
 * The Artifacts place: every artifact the account owns, from Desktop and the web, laid out like the
 * web library - a header with the search, a toolbar (status segments, the Filter popover with its
 * pills, sort, gallery or list), and a paged gallery (the first-time default) or quiet table.
 * Selecting an artifact opens it in a pane beside the list; expanding (the pane's button, a
 * double-click, or Mod+Shift+E) gives it the whole main area. Escape steps back one level: an open
 * peek first, then expanded to split, split to closed.
 */
export function ArtifactsMain({
  auth,
  initialFilter,
  accountKey,
  reload,
  onRefresh,
  api = window.b4m.chat,
  onOpenInChat,
  openRequest,
  onOpened,
  onShowInTown,
  appsApi = window.b4m.installedApps,
}: {
  /** The shell's auth state, so the place and the rest of the window agree on who is signed in. */
  auth: AuthState | null | undefined;
  /** Starts the place on these filters instead of the default (Live when anything is live, else All). */
  initialFilter?: ArtifactsFilter;
  /** Changes when the signed-in account does, which drops every loaded page and the selection. */
  accountKey: string;
  /** Bumped by the shell to re-read the list and the filter counts together. */
  reload: number;
  onRefresh: () => void;
  api?: ArtifactsApi;
  onOpenInChat: (artifact: ChatArtifactView, summary: ChatArtifactSummary) => void;
  /** An artifact picked in another place, to open in the pane; `onOpened` says it is done with. */
  openRequest?: ChatArtifactSummary | null;
  onOpened?: () => void;
  /** Absent while the Town is not offered. */
  onShowInTown?: (summary: ChatArtifactSummary) => void;
  appsApi?: InstalledAppsApi;
}) {
  const signedIn = auth?.status === 'signed-in';
  const mode = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  // Live until the first list says nothing is live, then All: see the effect below.
  const [filter, setFilter] = useState<ArtifactsFilter>(
    initialFilter ?? { ...DEFAULT_ARTIFACTS_FILTER, status: 'live' }
  );
  const startFilter = useRef<ArtifactsFilter>(initialFilter ?? { ...DEFAULT_ARTIFACTS_FILTER, status: 'live' });
  const defaultResolved = useRef(initialFilter !== undefined);
  const [view, setView] = useState<ArtifactsView>(readView);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<ChatArtifactSortBy>('updatedAt');
  const [selection, setSelection] = useState<Selection>(null);
  const [publishRequest, setPublishRequest] = useState<{ id: string; nonce: number } | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ id: string } | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const searchField = useRef<HTMLInputElement | null>(null);
  const { peek, handlers: peekHandlers } = usePeek();
  const installed = useInstalledApps(appsApi, accountKey, reload, signedIn);
  const [section, setSection] = useState<'all' | 'installed'>('all');
  // The switch is hidden while there is nothing behind it: installs off and nothing installed.
  const offersInstalled = installed.available || installed.apps.length > 0;
  const showingInstalled = offersInstalled && section === 'installed';
  const closePeek = peekHandlers.close;
  const expandedRef = useRef(false);
  expandedRef.current = selection?.expanded ?? false;
  const peekOpen = useRef(false);
  peekOpen.current = peek !== null;

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const origin = originOf(filter);
  const feed = useArtifactsFeed(
    {
      search,
      sortBy,
      origin,
      types: filter.types,
      liveStatus: filter.status === 'all' ? null : filter.status,
      access: filter.access,
    },
    accountKey,
    reload,
    signedIn,
    api
  );
  const { bodies, near, now, reset } = useArtifactBodies(api);
  const loadThumbnail = useThumbnailLoader(api, accountKey, reload);
  const counts = useArtifactCounts(accountKey, reload, signedIn, api, origin);

  // The default filter is Live for someone with a live artifact and All for someone without, so the
  // first screen is never an empty list. Decided once, by the first list that settles unfiltered.
  useEffect(() => {
    if (defaultResolved.current || feed.initial || feed.loading) return;
    if (search.trim() || filter.types.length > 0 || filter.origins.length > 0) return;
    defaultResolved.current = true;
    const anyLive = feed.facets ? feed.facets.live > 0 : feed.items.length > 0;
    if (!anyLive) setFilter(current => ({ ...current, status: 'all' }));
  }, [feed.initial, feed.loading, feed.facets, feed.items.length, filter.types, filter.origins, search]);

  const changeFilter = useCallback(
    (next: ArtifactsFilter) => {
      // Picking a status (or an access, which implies one) ends the default-filter rule.
      if (next.status !== filter.status || next.access.length > 0) defaultResolved.current = true;
      setFilter(next);
    },
    [filter.status]
  );
  const changeStatus = useCallback(
    // An access level only exists on a live page, so leaving Live drops any access picked.
    (status: StatusFilter) => {
      defaultResolved.current = true;
      setFilter(current => ({ ...current, status, access: status === 'live' ? current.access : [] }));
    },
    []
  );
  const changeView = useCallback(
    (next: ArtifactsView) => {
      closePeek();
      setView(next);
      try {
        window.localStorage.setItem(VIEW_STORAGE_KEY, next);
      } catch {
        // A view that cannot be remembered is still the view the user picked.
      }
    },
    [closePeek]
  );

  // A reload drops every cached body; the open pane needs its own back, since nothing else may ask for it.
  const openId = useRef<string | null>(null);
  useEffect(() => {
    reset();
    if (openId.current) now(openId.current);
  }, [reset, now, accountKey, reload]);
  const firstAccount = useRef(true);
  useEffect(() => {
    setSelection(null);
    if (firstAccount.current) {
      firstAccount.current = false;
      return;
    }
    defaultResolved.current = initialFilter !== undefined;
    setFilter(startFilter.current);
  }, [accountKey]);
  useEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
    closePeek();
  }, [filter, search, sortBy, closePeek]);
  // A re-read replaces the rows, and with them the thumbnail the card is anchored to.
  useEffect(closePeek, [accountKey, reload, closePeek]);

  // The card is placed against the thumbnail once; a scroll would leave it pointing at nothing.
  useEffect(() => {
    const el = scroller.current;
    if (!peek || !el) return;
    el.addEventListener('scroll', closePeek, { passive: true });
    return () => el.removeEventListener('scroll', closePeek);
  }, [peek, closePeek]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target) || !searchField.current || expandedRef.current) return;
      event.preventDefault();
      searchField.current.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const select = useCallback(
    (summary: ChatArtifactSummary) => {
      setPublishRequest(null);
      setFocusRequest(null);
      setSelection(current => ({ summary, expanded: current?.summary.id === summary.id ? current.expanded : false }));
      now(summary.id);
    },
    [now]
  );
  // Below the account effect, which clears the selection on mount.
  useEffect(() => {
    if (!openRequest) return;
    setSection('all');
    select(openRequest);
    // What was picked has gone from the screen, and the keyboard focus with it.
    setFocusRequest({ id: openRequest.id });
    onOpened?.();
  }, [openRequest, onOpened, select]);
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
  openId.current = selectedId;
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
        publicId: result.publicId ?? previous?.publicId ?? '',
        url,
        visibility,
        access: visibility,
        gateKind: null,
        viewCount: previous?.viewCount ?? 0,
        viewsLast7Days: previous?.viewsLast7Days ?? Array<number>(ARTIFACT_VIEW_TREND_DAYS).fill(0),
        lastViewedAt: previous?.lastViewedAt ?? null,
        liveCount: previous?.liveCount ?? 1,
        ...(previous?.hasThumbnail ? { hasThumbnail: true } : {}),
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

  const webBase = signedIn ? auth.environment.url.replace(/\/+$/, '') : undefined;
  const webUrlFor = useCallback(
    (id: string) => (webBase ? `${webBase}/artifacts/${encodeURIComponent(id)}` : null),
    [webBase]
  );
  const pageSettings = useCallback(
    (summary: ChatArtifactSummary) => {
      const url = webUrlFor(summary.id);
      if (url) void window.b4m.shell.openExternal(url);
    },
    [webUrlFor]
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
      // An open peek takes the first Escape (see usePeek).
      if (peekOpen.current) return;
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

  // The peeked card's body, so its preview can draw even before its thumbnail scrolled near.
  const peekId = peek?.id ?? null;
  const peekSummary = peekId ? feed.items.find(item => item.id === peekId) : undefined;
  useEffect(() => {
    if (peekId && peekSummary && isDrawable(peekSummary.type)) now(peekId);
  }, [peekId, peekSummary, now]);

  const detail = selection && (
    <ArtifactDetailPane
      key={selection.summary.id}
      summary={freshest ?? selection.summary}
      actions={actions}
      settling={feed.initial || feed.loading}
      publishRequest={publishRequest}
      focusRequest={focusRequest?.id === selection.summary.id ? focusRequest : null}
      onPublished={onPublished}
      onAccessChanged={onAccessChanged}
      body={bodies[selection.summary.id]}
      expanded={selection.expanded}
      api={api}
      webUrl={webUrlFor(selection.summary.id)}
      onRetry={() => now(selection.summary.id)}
      onToggleExpanded={toggleExpanded}
      onClose={close}
      onOpenInChat={onOpenInChat}
      onShowInTown={onShowInTown}
      installed={installed}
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

  const compact = selectedId !== null;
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
    content =
      view === 'list' ? (
        <TableFrame testId="artifacts-place-loading">
          <TableHeader compact={compact} />
          {Array.from({ length: SKELETON_COUNT }, (_, index) => (
            <ListSkeletonRow key={index} compact={compact} />
          ))}
        </TableFrame>
      ) : (
        <Box
          sx={{ display: 'grid', gridTemplateColumns: GALLERY_COLUMNS, gap: 2 }}
          aria-busy="true"
          data-testid="artifacts-place-loading"
        >
          {Array.from({ length: SKELETON_COUNT }, (_, index) => (
            <GallerySkeletonCard key={index} />
          ))}
        </Box>
      );
  } else if (feed.items.length === 0 && !feed.hasMore) {
    content = filtering ? (
      <CenteredState
        title={search.trim() ? `No artifacts match "${search.trim()}"` : 'No artifacts match these filters'}
        body="Try another search or clear the filters."
        action={
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => {
              setSearchInput('');
              setSearch('');
              defaultResolved.current = true;
              setFilter(DEFAULT_ARTIFACTS_FILTER);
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
        body={
          'Ask any model to "make an HTML page", a diagram or a chart in a chat, and it lands here. You can publish any artifact as a live link.'
        }
        testId="artifacts-place-empty"
      />
    );
  } else {
    // Can start empty with more to fetch: against a server without `excludeTags`, the Web filter
    // may drop a whole page of desktop rows (see ArtifactLibrary.list).
    const remaining = Math.max(0, feed.total - feed.items.length);
    const itemProps = (summary: ChatArtifactSummary): ArtifactItemProps => ({
      summary,
      selected: summary.id === selectedId,
      mode,
      actions,
      body: bodies[summary.id],
      onNear: near,
      scroller,
      onSelect: select,
      onExpand: expand,
      onOpenInChat: openFromCard,
      onPublish: publishFromCard,
      ...(webBase ? { onPageSettings: pageSettings } : {}),
      onShowInTown,
    });
    const row = (summary: ChatArtifactSummary) => (
      <ArtifactRow
        key={summary.id}
        {...itemProps(summary)}
        compact={compact}
        peeking={peekId === summary.id}
        peek={peekHandlers}
      />
    );
    let list: ReactNode;
    if (view === 'grid') {
      list = (
        <Box sx={{ display: 'grid', gridTemplateColumns: GALLERY_COLUMNS, gap: 2 }} data-testid="artifacts-place-grid">
          {feed.items.map(summary => (
            <ArtifactGalleryCard key={summary.id} {...itemProps(summary)} />
          ))}
        </Box>
      );
    } else if (filter.status === 'all') {
      // Live first under its own heading, from the rows loaded so far; the counts are the whole library's.
      const liveRows = feed.items.filter(item => item.live);
      const draftRows = feed.items.filter(item => !item.live);
      list = (
        <TableFrame testId="artifacts-place-table">
          <TableHeader compact={compact} />
          {liveRows.length > 0 && (
            <GroupHeading label="Live" count={feed.facets?.live} testId="artifacts-place-group-live" />
          )}
          {liveRows.map(row)}
          {draftRows.length > 0 && (
            <GroupHeading
              label="Not published"
              count={feed.facets?.notPublished}
              testId="artifacts-place-group-not-published"
            />
          )}
          {draftRows.map(row)}
        </TableFrame>
      );
    } else {
      list = (
        <TableFrame testId="artifacts-place-table">
          <TableHeader compact={compact} />
          {feed.items.map(row)}
        </TableFrame>
      );
    }
    content = (
      <Stack spacing={2}>
        {list}
        {feed.error && (
          <Typography level="body-sm" color="danger" textAlign="center" data-testid="artifacts-place-page-error">
            {feed.error}
          </Typography>
        )}
        <Typography level="body-xs" textColor="text.tertiary" textAlign="center" data-testid="artifacts-place-showing">
          {`Showing ${feed.items.length} of ${Math.max(feed.total, feed.items.length)}`}
        </Typography>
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
    <ArtifactThumbnailContext.Provider value={loadThumbnail}>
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
            alignItems="flex-start"
            sx={{ px: 2, pt: 2, pb: 1, columnGap: 2, rowGap: 1, flexWrap: 'wrap' }}
            data-testid="artifacts-place-header"
          >
            <Box sx={{ flex: '1 1 240px', minWidth: 0 }}>
              <Typography level="h3" data-testid="artifacts-place-title">
                Artifacts
              </Typography>
              <Typography level="body-sm" textColor="text.tertiary">
                Everything you've made, from notebooks, projects and the API. Publish any of them as a live link.
              </Typography>
            </Box>
            {offersInstalled && (
              <Stack direction="row" spacing={1} alignItems="center">
                <ToggleButtonGroup
                  size="sm"
                  variant="outlined"
                  color="neutral"
                  value={showingInstalled ? 'installed' : 'all'}
                  onChange={(_event, value) => {
                    if (!value) return;
                    closePeek();
                    close();
                    setSection(value);
                  }}
                  aria-label="Show"
                  sx={{ mt: 0.5 }}
                  data-testid="artifacts-place-section-toggle"
                >
                  <Button value="all" data-testid="artifacts-place-section-all-btn">
                    All
                  </Button>
                  <Button value="installed" data-testid="artifacts-place-section-installed-btn">
                    Installed
                  </Button>
                </ToggleButtonGroup>
                {showingInstalled && (
                  <IconButton
                    size="sm"
                    variant="outlined"
                    color="neutral"
                    aria-label="Refresh installed apps"
                    onClick={onRefresh}
                    data-testid="artifacts-place-installed-refresh-btn"
                  >
                    <ReloadIcon />
                  </IconButton>
                )}
              </Stack>
            )}
            {!showingInstalled && (
              <Input
                size="sm"
                value={searchInput}
                onChange={event => setSearchInput(event.target.value)}
                placeholder="Search artifacts"
                startDecorator={<SearchIcon />}
                endDecorator={
                  <Box
                    component="kbd"
                    aria-hidden="true"
                    sx={{
                      fontFamily: 'inherit',
                      fontSize: 'xs',
                      color: 'text.tertiary',
                      px: 0.75,
                      borderRadius: 'xs',
                      border: '1px solid',
                      borderColor: 'divider',
                    }}
                    data-testid="artifacts-place-search-hint"
                  >
                    /
                  </Box>
                }
                slotProps={{
                  input: {
                    ref: searchField,
                    'data-testid': 'artifacts-place-search-input',
                    'aria-label': 'Search artifacts',
                    'aria-keyshortcuts': '/',
                  },
                }}
                sx={{ width: 280, maxWidth: '100%', mt: 0.5 }}
              />
            )}
          </Stack>
          {!showingInstalled && (
            <Stack
              direction="row"
              alignItems="center"
              sx={{ px: 2, py: 1, columnGap: 1, rowGap: 1, flexWrap: 'wrap' }}
              data-testid="artifacts-place-toolbar"
            >
              <StatusSegments value={filter.status} facets={feed.facets} onChange={changeStatus} />
              <Box sx={{ flex: '1 1 auto', minWidth: 0 }}>
                <FilterPopover filter={filter} counts={counts} facets={feed.facets} onChange={changeFilter} />
              </Box>
              <Select
                size="sm"
                variant="plain"
                value={sortBy}
                onChange={(_event, value) => value && setSortBy(value)}
                aria-label="Sort"
                slotProps={{ button: { 'data-testid': 'artifacts-place-sort-select' } }}
                sx={{ minWidth: 140 }}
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
              <ToggleButtonGroup
                size="sm"
                variant="outlined"
                color="neutral"
                value={view}
                onChange={(_event, value) => value && changeView(value)}
                aria-label="View"
                data-testid="artifacts-place-view-toggle"
              >
                <IconButton value="grid" aria-label="Gallery" data-testid="artifacts-place-view-grid-btn">
                  <GridIcon />
                </IconButton>
                <IconButton value="list" aria-label="List" data-testid="artifacts-place-view-list-btn">
                  <ListIcon />
                </IconButton>
              </ToggleButtonGroup>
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
          )}
          <Box ref={scroller} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 2, py: 2, ...thinScrollbarSx }}>
            {showingInstalled && installed.api ? (
              <InstalledAppsList apps={installed.apps} api={installed.api} />
            ) : (
              content
            )}
          </Box>
        </Stack>
        {detail}
        {overlay}
        {peek && peekSummary && view === 'list' && !expanded && (
          <PeekCard summary={peekSummary} anchor={peek.anchor} body={bodies[peekSummary.id]} mode={mode} />
        )}
      </Stack>
    </ArtifactThumbnailContext.Provider>
  );
}
