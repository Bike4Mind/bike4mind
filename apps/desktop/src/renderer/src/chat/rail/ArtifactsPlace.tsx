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
import ToggleButtonGroup from '@mui/joy/ToggleButtonGroup';
import Tooltip from '@mui/joy/Tooltip';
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
  formatArtifactDate,
  initialOf,
  sourceLine,
  typeLabel,
} from '../artifactLibrary';
import { ExternalLinkIcon, GridIcon, LinkIcon, ListIcon, ReloadIcon, SearchIcon } from '../icons';
import { thinScrollbarSx } from '../layout';
import { isMac } from '../platform';
import { ArtifactDetailPane } from './ArtifactDetailPane';
import { ArtifactCardMenu, type ArtifactMenuHandlers } from './ArtifactMenu';
import { ACCESS_FILTERS, ACCESS_META, ArtifactStatusBadge, STATUS_FILTERS } from './artifactLive';
import { toTarget, useArtifactActions, type ArtifactActions } from './useArtifactActions';
import {
  type ArtifactsApi,
  type CardBody,
  useArtifactBodies,
  useArtifactCounts,
  useArtifactsFeed,
} from './useArtifactsFeed';

const SEARCH_DEBOUNCE_MS = 300;

/** The place's filters. */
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

const VIEW_STORAGE_KEY = 'artifacts-place-view';
type ArtifactsView = 'list' | 'grid';

function readView(): ArtifactsView {
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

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

function FacetChip({
  label,
  count,
  selected,
  icon,
  onClick,
  testId,
}: {
  label: string;
  count?: number;
  selected: boolean;
  icon?: ReactNode;
  onClick: () => void;
  testId: string;
}) {
  return (
    <Chip
      size="sm"
      variant={selected ? 'solid' : 'outlined'}
      color={selected ? 'primary' : 'neutral'}
      startDecorator={icon}
      onClick={onClick}
      slotProps={{ action: { 'aria-pressed': selected, 'data-testid': testId } }}
    >
      {label}
      {count !== undefined && (
        <Box component="span" sx={{ ml: 0.5, opacity: 0.75 }} data-testid={`${testId}-count`}>
          {count}
        </Box>
      )}
    </Chip>
  );
}

function FacetGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Stack direction="row" alignItems="center" sx={{ flexWrap: 'wrap', columnGap: 0.75, rowGap: 0.5, minWidth: 0 }}>
      <Typography
        level="body-xs"
        textColor="text.tertiary"
        sx={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', mr: 0.25 }}
      >
        {label}
      </Typography>
      {children}
    </Stack>
  );
}

function statusCount(facets: ChatArtifactFacets, status: ArtifactsFilter['status']): number {
  if (status === 'live') return facets.live;
  if (status === 'notPublished') return facets.notPublished;
  return facets.all;
}

/**
 * The place's one filter row, the web library's groups in its order: Status, Access (only while
 * something is live), Type, then Origin, which only Desktop has. Status and Access counts are the
 * list's own `facets`, so they follow the search; Type and Origin counts are one-row reads (see
 * ArtifactLibrary.counts), since the server has no group-by. A count that has not arrived is
 * left off rather than shown as zero.
 */
function FilterBar({
  filter,
  counts,
  facets,
  onChange,
}: {
  filter: ArtifactsFilter;
  counts: ChatArtifactCounts | null;
  facets: ChatArtifactFacets | null;
  /** `status` is true when the user picked a status, which ends the default-filter rule. */
  onChange: (filter: ArtifactsFilter, status?: boolean) => void;
}) {
  return (
    <Stack
      direction="row"
      sx={{
        flexWrap: 'wrap',
        columnGap: 2.5,
        rowGap: 1,
        px: 2,
        py: 1,
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
      data-testid="artifacts-place-filters"
    >
      <FacetGroup label="Status">
        {STATUS_FILTERS.map(entry => (
          <FacetChip
            key={entry.value}
            label={entry.label}
            count={facets ? statusCount(facets, entry.value) : undefined}
            selected={filter.status === entry.value}
            onClick={() =>
              onChange({ ...filter, status: entry.value, access: entry.value === 'live' ? filter.access : null }, true)
            }
            testId={`artifacts-place-status-${entry.value}-btn`}
          />
        ))}
      </FacetGroup>
      {(facets === null || facets.live > 0 || filter.access !== null) && (
        <FacetGroup label="Access">
          {ACCESS_FILTERS.map(level => (
            <FacetChip
              key={level}
              label={ACCESS_META[level].label}
              icon={ACCESS_META[level].icon}
              count={facets?.byAccess[level]}
              selected={filter.access === level}
              onClick={() =>
                onChange({ ...filter, access: filter.access === level ? null : level, status: 'live' }, true)
              }
              testId={`artifacts-place-access-${level}-btn`}
            />
          ))}
        </FacetGroup>
      )}
      <FacetGroup label="Type">
        {ARTIFACT_FILTER_TYPES.map(type => (
          <FacetChip
            key={type}
            label={typeLabel(type)}
            count={counts?.types?.[type]}
            selected={filter.type === type}
            onClick={() => onChange({ ...filter, type: filter.type === type ? null : type })}
            testId={`artifacts-place-type-${type}-btn`}
          />
        ))}
      </FacetGroup>
      <FacetGroup label="Origin">
        {ARTIFACT_ORIGINS.filter(entry => entry.value !== 'all').map(entry => (
          <FacetChip
            key={entry.value}
            label={entry.label}
            count={counts ? counts[entry.value as 'desktop' | 'web'] : undefined}
            selected={filter.origin === entry.value}
            onClick={() => onChange({ ...filter, origin: filter.origin === entry.value ? 'all' : entry.value })}
            testId={`artifacts-place-origin-${entry.value}-btn`}
          />
        ))}
      </FacetGroup>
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

interface ArtifactItemProps {
  summary: ChatArtifactSummary;
  selected: boolean;
  mode: 'light' | 'dark';
  actions: ArtifactActions;
  onSelect: (summary: ChatArtifactSummary) => void;
  onExpand: (summary: ChatArtifactSummary) => void;
  onOpenInChat: (summary: ChatArtifactSummary) => void;
  /** Opens the pane on this artifact with its Publish (or Manage access) form showing. */
  onPublish: (summary: ChatArtifactSummary) => void;
}

function menuHandlers(
  summary: ChatArtifactSummary,
  target: ReturnType<typeof toTarget>,
  { actions, onOpenInChat, onPublish }: Pick<ArtifactItemProps, 'actions' | 'onOpenInChat' | 'onPublish'>
): ArtifactMenuHandlers {
  return {
    openInChat: () => onOpenInChat(summary),
    copyLiveLink: () => actions.copyLiveLink(target),
    openLivePage: () => actions.openLivePage(target),
    publishOrManage: () => onPublish(summary),
    rename: () => actions.requestRename(target),
    download: () => actions.download(target),
    unpublish: () => actions.requestUnpublish(target),
    delete: () => actions.requestDelete(target),
  };
}

/** The first letter on a muted tint: what a thumbnail shows when there is nothing it can draw. */
function InitialAvatar({ id, title, mode, size }: { id: string; title: string; mode: 'light' | 'dark'; size: number }) {
  const avatar = avatarColors(id, mode);
  return (
    <Box
      sx={{
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: size > 30 ? 'md' : 'sm',
        display: 'grid',
        placeItems: 'center',
        bgcolor: avatar.background,
        color: avatar.color,
        fontSize: size > 30 ? 17 : 12,
        fontWeight: 600,
        userSelect: 'none',
      }}
      data-testid="artifacts-place-avatar"
    >
      {initialOf(title)}
    </Box>
  );
}

const TABLE_COLUMNS = 'minmax(0, 1fr) 130px 84px 80px 70px 100px 112px';
// Beside the 420px pane there is no room for the detail columns; the pane shows them instead.
const TABLE_COLUMNS_COMPACT = 'minmax(0, 1fr) 130px 112px';
const CELL_END = { justifySelf: 'end', textAlign: 'right' } as const;

function TableHeader({ compact }: { compact: boolean }) {
  const heading = (label: string, end = false) => (
    <Typography
      level="body-xs"
      textColor="text.tertiary"
      sx={{ fontSize: 11, letterSpacing: '0.05em', textTransform: 'uppercase', ...(end ? CELL_END : {}) }}
    >
      {label}
    </Typography>
  );
  return (
    <Box
      role="row"
      sx={{
        display: 'grid',
        gridTemplateColumns: compact ? TABLE_COLUMNS_COMPACT : TABLE_COLUMNS,
        columnGap: 1.5,
        alignItems: 'center',
        px: 1.5,
        py: 0.75,
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
      data-testid="artifacts-place-table-head"
    >
      {heading('Title')}
      {heading('Status')}
      {!compact && (
        <>
          {heading('Type')}
          {heading('Versions', true)}
          {heading('Views', true)}
          {heading('Updated')}
        </>
      )}
      <Box />
    </Box>
  );
}

/**
 * One artifact as a table row, the web library's columns: the title over where it came from,
 * its status, type, versions, views and age, with quick actions on hover and the more menu.
 * Memoized because a keystroke in the search re-renders the place.
 */
const ArtifactRow = memo(function ArtifactRow({
  summary,
  selected,
  mode,
  compact,
  actions,
  onSelect,
  onExpand,
  onOpenInChat,
  onPublish,
}: ArtifactItemProps & { compact: boolean }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const target = toTarget(summary);
  const live = target.live;
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

  return (
    <Box
      role="row"
      tabIndex={0}
      aria-selected={selected}
      onClick={() => onSelect(summary)}
      onDoubleClick={() => onExpand(summary)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(summary);
        }
      }}
      // Shift+F10 and the context-menu key reach here as `contextmenu`, on the focused row.
      onContextMenu={event => {
        event.preventDefault();
        setMenuOpen(true);
      }}
      data-testid="artifacts-place-card"
      data-artifact-id={summary.id}
      sx={theme => ({
        display: 'grid',
        gridTemplateColumns: compact ? TABLE_COLUMNS_COMPACT : TABLE_COLUMNS,
        columnGap: 1.5,
        alignItems: 'center',
        px: 1.5,
        py: 0.75,
        minWidth: 0,
        cursor: 'pointer',
        borderBottom: '1px solid',
        borderColor: 'divider',
        bgcolor: selected ? 'primary.softBg' : undefined,
        '&:hover': { bgcolor: selected ? 'primary.softBg' : 'neutral.plainHoverBg' },
        '&:hover .artifacts-place-row-quick, &:focus-within .artifacts-place-row-quick': { opacity: 1 },
        [theme.focus.selector]: theme.focus.default,
      })}
    >
      <Stack direction="row" spacing={1.25} alignItems="center" sx={{ minWidth: 0 }}>
        <InitialAvatar id={summary.id} title={summary.title} mode={mode} size={26} />
        <Box sx={{ minWidth: 0 }}>
          <Typography level="title-sm" noWrap title={summary.title} data-testid="artifacts-place-card-title">
            {summary.title}
          </Typography>
          <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="artifacts-place-card-source">
            {sourceLine(summary.source)}
          </Typography>
        </Box>
      </Stack>
      <Box sx={{ minWidth: 0 }}>
        <ArtifactStatusBadge live={summary.live} testId="artifacts-place-card-status" />
      </Box>
      {!compact && (
        <>
          <Box>
            <Chip size="sm" variant="outlined" color="neutral" data-testid="artifacts-place-card-type">
              {typeLabel(summary.type)}
            </Chip>
          </Box>
          <Typography level="body-sm" sx={CELL_END} data-testid="artifacts-place-card-versions">
            {summary.currentVersion ?? 1}
          </Typography>
          <Typography level="body-sm" sx={CELL_END} data-testid="artifacts-place-card-views">
            {live ? live.viewCount.toLocaleString() : '\u2013'}
          </Typography>
          <Typography level="body-sm" textColor="text.secondary" noWrap data-testid="artifacts-place-card-updated">
            {formatArtifactDate(summary.updatedAt)}
          </Typography>
        </>
      )}
      <Stack
        direction="row"
        spacing={0.25}
        alignItems="center"
        justifyContent="flex-end"
        onClick={stop}
        onDoubleClick={stop}
      >
        <Stack
          direction="row"
          spacing={0.25}
          className="artifacts-place-row-quick"
          sx={{ opacity: selected || menuOpen ? 1 : 0, '&:focus-within': { opacity: 1 } }}
        >
          {live ? (
            <>
              <Tooltip title="Copy live link" size="sm">
                <IconButton
                  size="sm"
                  variant="plain"
                  color="neutral"
                  aria-label={`Copy live link for ${summary.title}`}
                  onClick={() => actions.copyLiveLink(target)}
                  data-testid="artifacts-place-row-copy-btn"
                >
                  <LinkIcon />
                </IconButton>
              </Tooltip>
              <Tooltip title="Open live page" size="sm">
                <IconButton
                  size="sm"
                  variant="plain"
                  color="neutral"
                  aria-label={`Open live page for ${summary.title}`}
                  onClick={() => actions.openLivePage(target)}
                  data-testid="artifacts-place-row-open-btn"
                >
                  <ExternalLinkIcon />
                </IconButton>
              </Tooltip>
            </>
          ) : (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              onClick={() => onPublish(summary)}
              data-testid="artifacts-place-row-publish-btn"
            >
              Publish
            </Button>
          )}
        </Stack>
        <ArtifactCardMenu
          inline
          open={menuOpen}
          onOpenChange={setMenuOpen}
          title={summary.title}
          selected
          live={live !== null}
          handlers={menuHandlers(summary, target, { actions, onOpenInChat, onPublish })}
        />
      </Stack>
    </Box>
  );
});

interface ArtifactTileProps extends ArtifactItemProps {
  body: CardBody | undefined;
  onNear: (id: string, near: boolean) => void;
  scroller: RefObject<HTMLDivElement | null>;
}

/**
 * One artifact as a card, the web library's: a thumbnail of the thing itself with its status on
 * it, then the title, where it came from and when, with its type and the more menu. Memoized
 * because a keystroke in the search re-renders the place.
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
  const date = formatArtifactDate(summary.updatedAt);

  useEffect(() => {
    onNear(summary.id, near);
  }, [near, onNear, summary.id]);
  useEffect(() => () => onNear(summary.id, false), [onNear, summary.id]);

  // A page preview is a live document, so it only runs near the viewport; a picture costs nothing
  // to keep once drawn. Only a type with a drawing is thumbnailed: source text over a card is not
  // a preview, so everything else shows the initial.
  const drawable = summary.type === 'html' || summary.type === 'svg' || summary.type === 'mermaid';
  const thumbnail =
    drawable && body?.state === 'ready' && (near || body.artifact.type !== 'html') ? body.artifact : null;
  const avatar = <InitialAvatar id={summary.id} title={summary.title} mode={mode} size={40} />;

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
            <ArtifactThumbnail
              artifact={thumbnail}
              mode={mode}
              fallback={
                <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>{avatar}</Box>
              }
            />
          ) : (
            <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>{avatar}</Box>
          )}
          {/* On a dark backing so the badge reads over any thumbnail, as on web. */}
          <Box
            sx={{
              position: 'absolute',
              top: 8,
              left: 8,
              zIndex: 1,
              p: '2px',
              borderRadius: 'md',
              bgcolor: '#15181c',
              border: '1px solid rgba(255, 255, 255, 0.16)',
            }}
          >
            <ArtifactStatusBadge live={summary.live} testId="artifacts-place-card-status" />
          </Box>
        </Box>
        <Stack spacing={0.5} sx={{ px: 1.25, pt: 1, pb: 1, minWidth: 0, width: '100%' }}>
          <Typography
            level="title-sm"
            title={summary.title}
            sx={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
            data-testid="artifacts-place-card-title"
          >
            {summary.title}
          </Typography>
          <Stack direction="row" spacing={0.75} alignItems="center" sx={{ minWidth: 0, pr: 4 }}>
            <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ flex: 1, minWidth: 0 }}>
              <span data-testid="artifacts-place-card-source">{sourceLine(summary.source)}</span>
              {date && ` \u00b7 ${date}`}
            </Typography>
            <Chip size="sm" variant="outlined" color="neutral" data-testid="artifacts-place-card-type">
              {typeLabel(summary.type)}
            </Chip>
          </Stack>
        </Stack>
      </Box>
      <ArtifactCardMenu
        open={menuOpen}
        onOpenChange={setMenuOpen}
        title={summary.title}
        selected={selected}
        live={live}
        buttonSx={{ top: 'auto', bottom: 6 }}
        handlers={menuHandlers(summary, target, { actions, onOpenInChat, onPublish })}
      />
    </Box>
  );
});

type Selection = { summary: ChatArtifactSummary; expanded: boolean } | null;

/**
 * The Artifacts place: every artifact the account owns, from Desktop and the web, laid out like the
 * web library - a header, a toolbar (search, sort, table or grid), one filter row, and a paged
 * table (the default) or card grid. Selecting an artifact opens it in a pane beside the list;
 * expanding (the pane's button, a double-click, or Mod+Shift+E) gives it the whole main area.
 * Escape steps back one level: expanded to split, split to closed.
 */
export function ArtifactsMain({
  auth,
  initialFilter,
  accountKey,
  reload,
  onRefresh,
  api = window.b4m.chat,
  onOpenInChat,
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
  const counts = useArtifactCounts(accountKey, reload, signedIn, api, filter.origin);

  // The default filter is Live for someone with a live artifact and All for someone without, so the
  // first screen is never an empty list. Decided once, by the first list that settles unfiltered.
  useEffect(() => {
    if (defaultResolved.current || feed.initial || feed.loading) return;
    if (search.trim() || filter.type !== null || filter.origin !== 'all') return;
    defaultResolved.current = true;
    const anyLive = feed.facets ? feed.facets.live > 0 : feed.items.length > 0;
    if (!anyLive) setFilter(current => ({ ...current, status: 'all' }));
  }, [feed.initial, feed.loading, feed.facets, feed.items.length, filter.type, filter.origin, search]);

  const changeFilter = useCallback((next: ArtifactsFilter, status = false) => {
    if (status) defaultResolved.current = true;
    setFilter(next);
  }, []);
  const changeView = useCallback((next: ArtifactsView) => {
    setView(next);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // A view that cannot be remembered is still the view the user picked.
    }
  }, []);

  // A reload drops every cached body; the open pane needs its own back, since a row (unlike a card) draws no thumbnail that would ask.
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
      onSelect: select,
      onExpand: expand,
      onOpenInChat: openFromCard,
      onPublish: publishFromCard,
    });
    content = (
      <Stack spacing={2}>
        {view === 'list' ? (
          <Box role="table" aria-label="Artifacts" data-testid="artifacts-place-table">
            <TableHeader compact={selectedId !== null} />
            {feed.items.map(summary => (
              <ArtifactRow key={summary.id} {...itemProps(summary)} compact={selectedId !== null} />
            ))}
          </Box>
        ) : (
          <Box
            sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(240px, 100%), 1fr))', gap: 2 }}
            data-testid="artifacts-place-grid"
          >
            {feed.items.map(summary => (
              <ArtifactTile
                key={summary.id}
                {...itemProps(summary)}
                body={bodies[summary.id]}
                onNear={near}
                scroller={scroller}
              />
            ))}
          </Box>
        )}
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
        <Box sx={{ px: 2, pt: 2, pb: 1 }} data-testid="artifacts-place-header">
          <Typography level="h3" data-testid="artifacts-place-title">
            Artifacts
          </Typography>
          <Typography level="body-sm" textColor="text.tertiary">
            Everything you've made, from notebooks, projects and the API. Publish any of them as a live link.
          </Typography>
        </Box>
        <Stack
          direction="row"
          alignItems="center"
          spacing={1}
          sx={{ px: 2, py: 1 }}
          data-testid="artifacts-place-toolbar"
        >
          <Input
            size="sm"
            value={searchInput}
            onChange={event => setSearchInput(event.target.value)}
            placeholder="Search titles and descriptions"
            startDecorator={<SearchIcon />}
            slotProps={{ input: { 'data-testid': 'artifacts-place-search-input', 'aria-label': 'Search artifacts' } }}
            sx={{ flex: 1, minWidth: 0, maxWidth: 420 }}
          />
          <Select
            size="sm"
            value={sortBy}
            onChange={(_event, value) => value && setSortBy(value)}
            aria-label="Sort"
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
          <ToggleButtonGroup
            size="sm"
            variant="outlined"
            color="neutral"
            value={view}
            onChange={(_event, value) => value && changeView(value)}
            aria-label="View"
            data-testid="artifacts-place-view-toggle"
          >
            <IconButton value="list" aria-label="List" data-testid="artifacts-place-view-list-btn">
              <ListIcon />
            </IconButton>
            <IconButton value="grid" aria-label="Grid" data-testid="artifacts-place-view-grid-btn">
              <GridIcon />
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
        <FilterBar filter={filter} counts={counts} facets={feed.facets} onChange={changeFilter} />
        <Box ref={scroller} sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 2, py: 2, ...thinScrollbarSx }}>
          {content}
        </Box>
      </Stack>
      {detail}
      {overlay}
    </Stack>
  );
}
