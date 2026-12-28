import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import ButtonGroup from '@mui/joy/ButtonGroup';
import CircularProgress from '@mui/joy/CircularProgress';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import { useTheme } from '@mui/joy/styles';
import Typography from '@mui/joy/Typography';
import {
  BOB_LABEL_MAX,
  bobHistoryRowId,
  type BobApi,
  type BobHistoryCursor,
  type BobHistoryList,
  type BobHistoryRow,
  type BobResult,
  type BobRun,
} from '@shared/bob';
import { ArchiveIcon, CloseIcon, MoreIcon, PenIcon, ReloadIcon, StarIcon, TrashIcon } from '../icons';
import { thinScrollbarSx } from '../layout';
import { useMenuDismiss } from '../rail/useMenuDismiss';
import { BobSignedInBadge } from './BobSignedInBadge';
import { BOB_RADIUS, bobScopeVars } from './bobStyles';
import { siteHost } from './siteHost';

export type BobHistoryTab = 'recent' | 'favorites' | 'archived';

/** A read started in this session, listed at the top until it settles. */
export interface BobStartedRun {
  runId: string;
  url: string;
  createdAt: string;
}

interface HistoryList {
  rows: BobHistoryRow[];
  cursor: BobHistoryCursor | null;
  loaded: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

type Lists = Record<BobHistoryList, HistoryList>;

type RowChange = { favorite?: boolean; label?: string | null; archived?: boolean };

const EMPTY_LIST: HistoryList = {
  rows: [],
  cursor: null,
  loaded: false,
  loading: false,
  loadingMore: false,
  error: null,
};

const ROW_REM = 3;
const OVERSCAN = 8;
// Rows drawn before the list has a measured height (first paint, jsdom).
const FALLBACK_ROWS = 40;

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const without = (rows: BobHistoryRow[], id: string) => rows.filter(row => bobHistoryRowId(row) !== id);
const timeOf = (row: BobHistoryRow) => {
  const at = Date.parse(row.createdAt);
  return Number.isNaN(at) ? 0 : at;
};

function insertAt(rows: BobHistoryRow[], row: BobHistoryRow, index: number): BobHistoryRow[] {
  const next = [...rows];
  next.splice(index < 0 ? next.length : Math.min(index, next.length), 0, row);
  return next;
}

function appendRows(rows: BobHistoryRow[], page: BobHistoryRow[]): BobHistoryRow[] {
  const seen = new Set(rows.map(bobHistoryRowId));
  return [...rows, ...page.filter(row => !seen.has(bobHistoryRowId(row)))];
}

/** The name as Bob stores it: blank clears it, whitespace collapses, at most BOB_LABEL_MAX characters. */
export function normalizeBobLabel(value: string): { ok: true; label: string | null } | { ok: false; error: string } {
  const label = value
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label) return { ok: true, label: null };
  if ([...label].length > BOB_LABEL_MAX) {
    return { ok: false, error: `A name can be at most ${BOB_LABEL_MAX} characters.` };
  }
  return { ok: true, label };
}

function rowTitle(row: BobHistoryRow): string {
  if (row.label) return row.label;
  return row.kind === 'run' ? siteHost(row.url) : `${siteHost(row.you)} vs ${siteHost(row.them)}`;
}

function rowSubtitle(row: BobHistoryRow, reading: boolean): string {
  if (reading) return 'Reading';
  const at = new Date(row.createdAt);
  const parts = [
    row.label ? (row.kind === 'run' ? siteHost(row.url) : `${siteHost(row.you)} vs ${siteHost(row.them)}`) : null,
    row.kind === 'comparison' && !row.label ? 'Comparison' : null,
    Number.isNaN(at.getTime()) ? null : dateFormat.format(at),
  ];
  return parts.filter(Boolean).join(' - ');
}

function rootFontPx(): number {
  const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : 16;
}

/** Draws only the rows in view (plus overscan) between two spacers, so hundreds of runs stay cheap. */
function WindowedRows({
  items,
  renderRow,
  footer,
  onNearEnd,
}: {
  items: BobHistoryRow[];
  renderRow: (row: BobHistoryRow) => ReactNode;
  footer?: ReactNode;
  onNearEnd?: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const count = items.length;
  const [range, setRange] = useState({ start: 0, end: Math.min(count, FALLBACK_ROWS) });
  const measure = useCallback(
    (scrolled: boolean) => {
      const el = scroller.current;
      const rowPx = ROW_REM * rootFontPx();
      const top = el?.scrollTop ?? 0;
      const height = el && el.clientHeight > 0 ? el.clientHeight : FALLBACK_ROWS * rowPx;
      const start = Math.max(0, Math.floor(top / rowPx) - OVERSCAN);
      const end = Math.min(count, Math.ceil((top + height) / rowPx) + OVERSCAN);
      setRange(prev => (prev.start === start && prev.end === end ? prev : { start, end }));
      if (scrolled && end >= count - OVERSCAN) onNearEnd?.();
    },
    [count, onNearEnd]
  );
  useLayoutEffect(() => measure(false), [measure]);
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);
  const end = Math.min(range.end, count);
  return (
    <Box
      ref={scroller}
      onScroll={() => measure(true)}
      sx={{ flex: 1, minHeight: 0, overflowY: 'auto', px: 1.25, pb: 2, ...thinScrollbarSx }}
      data-testid="bob-history-list"
    >
      <Box sx={{ height: `${range.start * ROW_REM}rem` }} />
      {items.slice(range.start, end).map(row => (
        <Fragment key={`${row.kind}:${bobHistoryRowId(row)}`}>{renderRow(row)}</Fragment>
      ))}
      <Box sx={{ height: `${Math.max(0, count - end) * ROW_REM}rem` }} />
      {footer}
    </Box>
  );
}

function HistoryRow({
  row,
  reading,
  selected,
  menuOpen,
  navigationDisabled,
  onOpen,
  onMenu,
}: {
  row: BobHistoryRow;
  reading: boolean;
  selected: boolean;
  menuOpen: boolean;
  navigationDisabled: boolean;
  onOpen: () => void;
  onMenu: (anchor: HTMLElement) => void;
}) {
  const title = rowTitle(row);
  return (
    <Stack
      direction="row"
      alignItems="center"
      sx={{
        position: 'relative',
        height: `calc(${ROW_REM}rem - 0.125rem)`,
        mb: '0.125rem',
        gap: 1.5,
        pl: 1.5,
        pr: 5,
        borderRadius: BOB_RADIUS.md,
        bgcolor: selected ? 'neutral.softBg' : undefined,
        '&:hover': { bgcolor: 'neutral.softBg' },
        '&::before': selected
          ? {
              content: '""',
              position: 'absolute',
              left: 0,
              top: '10%',
              height: '80%',
              width: '2px',
              borderRadius: '1px',
              bgcolor: 'primary.500',
            }
          : undefined,
        '& .bob-history-more': {
          position: 'absolute',
          right: '0.25rem',
          top: '50%',
          transform: 'translateY(-50%)',
          opacity: selected ? 1 : 0,
          transition: 'opacity 0.2s',
        },
        '&:hover .bob-history-more, &:focus-within .bob-history-more, & .bob-history-more[aria-expanded="true"]': {
          opacity: 1,
        },
        '@media (hover: none)': { '& .bob-history-more': { opacity: 1 } },
      }}
      data-testid="bob-history-row"
      data-row-id={bobHistoryRowId(row)}
    >
      <Box
        aria-hidden
        data-testid="bob-history-row-type-tag"
        sx={{
          flex: 'none',
          width: '1.25rem',
          height: '1.25rem',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: '0.25rem',
          fontSize: '0.875rem',
          fontWeight: 600,
          lineHeight: 1,
          color: 'text.secondary',
          bgcolor:
            row.kind === 'run'
              ? 'color-mix(in srgb, var(--joy-palette-primary-500) 12%, transparent)'
              : 'color-mix(in srgb, var(--bob-accent) 16%, transparent)',
        }}
      >
        {row.kind === 'run' ? 'R' : 'C'}
      </Box>
      <Box
        component="button"
        type="button"
        onClick={onOpen}
        disabled={navigationDisabled}
        aria-current={selected ? 'true' : undefined}
        data-testid="bob-history-row-open-btn"
        sx={{
          all: 'unset',
          flex: 1,
          minWidth: 0,
          cursor: navigationDisabled ? 'default' : 'pointer',
          '&:focus-visible': { outline: '2px solid', outlineColor: 'focusVisible', borderRadius: 'sm' },
        }}
      >
        <Typography level="body-xs" textColor="text.primary" noWrap data-testid="bob-history-row-title">
          {title}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="bob-history-row-subtitle">
          {rowSubtitle(row, reading)}
        </Typography>
      </Box>
      {row.signedIn === true && <BobSignedInBadge testId="bob-history-row-signed-in" label="Signed in" />}
      {row.favorite && (
        <Box
          sx={{ display: 'flex', color: 'var(--bob-accent)', px: 0.25 }}
          aria-label="Favorite"
          data-testid="bob-history-row-favorite"
        >
          <StarIcon filled />
        </Box>
      )}
      <IconButton
        className="bob-history-more"
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={`More actions for ${title}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={event => onMenu(event.currentTarget)}
        data-testid="bob-history-row-menu-btn"
      >
        <MoreIcon />
      </IconButton>
    </Stack>
  );
}

const TABS: { tab: BobHistoryTab; label: string }[] = [
  { tab: 'recent', label: 'Recent' },
  { tab: 'favorites', label: 'Favorites' },
  { tab: 'archived', label: 'Archived' },
];

/**
 * The Bob place's history: Recent, Favorites and Archived, paged newest first. Changes are applied at once and put
 * back when Bob refuses them, so a change never refetches the list. A read started here is listed on top while it
 * reads.
 */
export function BobSidebar({
  api,
  openRunId,
  openComparisonId,
  started,
  settledRun,
  navigationDisabled = false,
  onOpen,
  onDeleted,
}: {
  api: BobApi;
  openRunId: string | null;
  openComparisonId?: string | null;
  started: BobStartedRun | null;
  settledRun?: BobRun | null;
  navigationDisabled?: boolean;
  onOpen: (row: BobHistoryRow) => void;
  /** A confirmed delete, so the place can close an open comparison or any of its removed runs. */
  onDeleted: (row: BobHistoryRow) => void;
}) {
  const [tab, setTab] = useState<BobHistoryTab>('recent');
  const [lists, setLists] = useState<Lists>({ recent: EMPTY_LIST, archived: EMPTY_LIST });
  const [reading, setReading] = useState<BobHistoryRow[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: BobHistoryRow; list: BobHistoryList } | null>(null);
  const [renaming, setRenaming] = useState<{
    row: BobHistoryRow;
    list: BobHistoryList;
    value: string;
    error: string | null;
  } | null>(null);
  const [deleting, setDeleting] = useState<{ row: BobHistoryRow; list: BobHistoryList } | null>(null);
  const listsRef = useRef(lists);
  listsRef.current = lists;
  const readingRef = useRef(reading);
  readingRef.current = reading;
  const inflight = useRef(new Set<BobHistoryList>());
  const pendingDeletes = useRef(new Set<string>());
  const live = useRef(false);
  const anchor = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useMenuDismiss(menu !== null, closeMenu, anchor, menuRef);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const patchList = useCallback(
    (list: BobHistoryList, patch: (current: HistoryList) => Partial<HistoryList>) =>
      setLists(prev => ({ ...prev, [list]: { ...prev[list], ...patch(prev[list]) } })),
    []
  );

  const load = useCallback(
    async (list: BobHistoryList, more = false) => {
      if (inflight.current.has(list)) return;
      const cursor = more ? listsRef.current[list].cursor : null;
      if (more && !cursor) return;
      inflight.current.add(list);
      patchList(list, () => (more ? { loadingMore: true } : { loading: true, error: null }));
      let result: Awaited<ReturnType<BobApi['history']>>;
      try {
        result = await api.history(cursor ? { list, cursor } : { list });
      } catch (error) {
        result = { ok: false, kind: 'failed', error: messageOf(error) };
      }
      inflight.current.delete(list);
      if (!live.current) return;
      if (!result.ok) {
        const { error } = result;
        patchList(list, () => (more ? { loadingMore: false } : { loading: false, error }));
        if (more || listsRef.current[list].loaded) setNotice(error);
        return;
      }
      const { page } = result;
      // The view that watched a read started here may have closed before it settled; a listed run has settled.
      if (list === 'recent' && !more) {
        const listed = new Set(page.rows.map(bobHistoryRowId));
        setReading(prev =>
          prev.some(row => listed.has(bobHistoryRowId(row)))
            ? prev.filter(row => !listed.has(bobHistoryRowId(row)))
            : prev
        );
      }
      patchList(list, current => ({
        rows: more ? appendRows(current.rows, page.rows) : page.rows,
        cursor: page.cursor,
        loaded: true,
        loading: false,
        loadingMore: false,
        error: null,
      }));
    },
    [api, patchList]
  );

  useEffect(() => {
    void load('recent');
  }, [load]);

  const archived = lists.archived;
  useEffect(() => {
    if (tab === 'archived' && !archived.loaded && !archived.loading && !archived.error) void load('archived');
  }, [tab, archived.loaded, archived.loading, archived.error, load]);

  useEffect(() => {
    if (!started) return;
    const row: BobHistoryRow = {
      kind: 'run',
      runId: started.runId,
      url: started.url,
      createdAt: started.createdAt,
      favorite: false,
    };
    setReading(prev => (prev.some(item => bobHistoryRowId(item) === started.runId) ? prev : [row, ...prev]));
  }, [started]);

  const settle = useCallback((run: BobRun) => {
    if (run.status === 'reading') return;
    const row = readingRef.current.find(item => bobHistoryRowId(item) === run.runId);
    if (!row) return;
    setReading(prev => without(prev, run.runId));
    if (run.status === 'ok') {
      setLists(prev => ({
        ...prev,
        recent: { ...prev.recent, rows: [{ ...row, signedIn: run.signedIn }, ...without(prev.recent.rows, run.runId)] },
      }));
    }
  }, []);

  // The initial read can already be settled, so its view may never start a watcher.
  const anyReading = reading.length > 0;
  useEffect(() => {
    if (settledRun && reading.some(row => bobHistoryRowId(row) === settledRun.runId)) settle(settledRun);
  }, [settledRun, reading, settle]);

  useEffect(() => {
    if (!anyReading) return;
    return api.onRunChanged(event => {
      if (event.run) settle(event.run);
    });
  }, [api, anyReading, settle]);

  const change = async (row: BobHistoryRow, list: BobHistoryList, fields: RowChange) => {
    const id = bobHistoryRowId(row);
    let rollback: () => void;
    if (fields.archived !== undefined) {
      const other: BobHistoryList = list === 'recent' ? 'archived' : 'recent';
      const index = listsRef.current[list].rows.findIndex(item => bobHistoryRowId(item) === id);
      const moved: BobHistoryRow = { ...row, archivedAt: fields.archived ? new Date().toISOString() : null };
      setLists(prev => ({
        ...prev,
        [list]: { ...prev[list], rows: without(prev[list].rows, id) },
        [other]: prev[other].loaded ? { ...prev[other], rows: [moved, ...without(prev[other].rows, id)] } : prev[other],
      }));
      rollback = () =>
        setLists(prev => ({
          ...prev,
          [list]: { ...prev[list], rows: insertAt(without(prev[list].rows, id), row, index) },
          [other]: { ...prev[other], rows: without(prev[other].rows, id) },
        }));
    } else {
      const mapRows = (rows: BobHistoryRow[], patch: Partial<BobHistoryRow>) =>
        rows.map(item => (bobHistoryRowId(item) === id ? ({ ...item, ...patch } as BobHistoryRow) : item));
      const patch: Partial<BobHistoryRow> = {
        ...(fields.favorite !== undefined ? { favorite: fields.favorite } : {}),
        ...(fields.label !== undefined ? { label: fields.label } : {}),
      };
      const previous: Partial<BobHistoryRow> = {
        ...(fields.favorite !== undefined ? { favorite: row.favorite } : {}),
        ...(fields.label !== undefined ? { label: row.label ?? null } : {}),
      };
      setLists(prev => {
        let recent = mapRows(prev.recent.rows, patch);
        // A new star goes to the top of Favorites, as the server lists newest star first.
        if (fields.favorite) {
          const starred = recent.find(item => bobHistoryRowId(item) === id);
          if (starred) recent = [starred, ...without(recent, id)];
        }
        return {
          recent: { ...prev.recent, rows: recent },
          archived: { ...prev.archived, rows: mapRows(prev.archived.rows, patch) },
        };
      });
      rollback = () =>
        setLists(prev => ({
          recent: { ...prev.recent, rows: mapRows(prev.recent.rows, previous) },
          archived: { ...prev.archived, rows: mapRows(prev.archived.rows, previous) },
        }));
    }
    let result: BobResult<object>;
    try {
      result = await api.updateRun({ id, ...fields });
    } catch (error) {
      result = { ok: false, kind: 'failed', error: messageOf(error) };
    }
    if (!live.current || result.ok) return;
    rollback();
    setNotice(result.error);
  };

  const remove = async (row: BobHistoryRow, list: BobHistoryList) => {
    const id = bobHistoryRowId(row);
    if (pendingDeletes.current.has(id)) return;
    pendingDeletes.current.add(id);
    // An active read can settle before the delete is refused. Keep its status
    // listener attached until the request actually removes the read.
    const wasReading = readingRef.current.some(item => bobHistoryRowId(item) === id);
    const index = listsRef.current[list].rows.findIndex(item => bobHistoryRowId(item) === id);
    const removeFromLists = () =>
      setLists(prev => ({
        recent: { ...prev.recent, rows: without(prev.recent.rows, id) },
        archived: { ...prev.archived, rows: without(prev.archived.rows, id) },
      }));
    if (!wasReading) removeFromLists();
    let result: BobResult<object>;
    try {
      result = await api.deleteRun(id);
    } catch (error) {
      result = { ok: false, kind: 'failed', error: messageOf(error) };
    }
    pendingDeletes.current.delete(id);
    if (!live.current) return;
    if (result.ok) {
      setReading(prev => without(prev, id));
      removeFromLists();
      onDeleted(row);
      return;
    }
    if (!wasReading && index >= 0) {
      patchList(list, current => ({ rows: insertAt(without(current.rows, id), row, index) }));
    }
    setNotice(result.error);
  };

  const readingIds = useMemo(() => new Set(reading.map(bobHistoryRowId)), [reading]);
  const shown = useMemo(() => {
    if (tab === 'archived') return lists.archived.rows;
    if (tab === 'favorites') return lists.recent.rows.filter(row => row.favorite);
    const listed = lists.recent.rows.filter(row => !row.favorite);
    const listedIds = new Set(listed.map(bobHistoryRowId));
    const sorted = [...listed].sort((a, b) => timeOf(b) - timeOf(a));
    return [...reading.filter(row => !listedIds.has(bobHistoryRowId(row))), ...sorted];
  }, [tab, lists, reading]);

  const list: BobHistoryList = tab === 'archived' ? 'archived' : 'recent';
  const current = lists[list];
  const canPage = tab === 'recent' && current.cursor !== null;
  const loadOlder = useCallback(() => void load('recent', true), [load]);

  const isOpen = (row: BobHistoryRow) =>
    row.kind === 'run' ? row.runId === openRunId : row.comparisonId === openComparisonId;

  const menuRow = menu?.row ?? null;
  const menuIsReading = menuRow ? readingIds.has(bobHistoryRowId(menuRow)) : false;
  const menuItem = (label: string, run: () => void, testId: string, icon: ReactNode, danger = false) => (
    <MenuItem
      key={testId}
      color={danger ? 'danger' : undefined}
      onClick={() => {
        setMenu(null);
        run();
      }}
      data-testid={testId}
    >
      <ListItemDecorator>{icon}</ListItemDecorator>
      {label}
    </MenuItem>
  );

  const saveName = (event: FormEvent) => {
    event.preventDefault();
    if (!renaming) return;
    const normalized = normalizeBobLabel(renaming.value);
    if (!normalized.ok) {
      setRenaming({ ...renaming, error: normalized.error });
      return;
    }
    setRenaming(null);
    if (normalized.label !== (renaming.row.label ?? null)) {
      void change(renaming.row, renaming.list, { label: normalized.label });
    }
  };

  const mode = useTheme().palette.mode === 'light' ? 'light' : 'dark';
  const noteSx = { py: 1.5, px: 1.25 };

  let body: ReactNode;
  if (!current.loaded && current.error) {
    body = (
      <Stack spacing={1} sx={noteSx} data-testid="bob-history-error">
        <Typography level="body-xs" textColor="text.tertiary">
          {current.error}
        </Typography>
        <Button
          size="sm"
          variant="plain"
          color="neutral"
          onClick={() => void load(list)}
          data-testid="bob-history-retry-btn"
        >
          Try again
        </Button>
      </Stack>
    );
  } else if (!current.loaded && shown.length === 0) {
    body = (
      <Stack alignItems="center" sx={noteSx} data-testid="bob-history-loading">
        <CircularProgress size="sm" />
      </Stack>
    );
  } else if (shown.length === 0 && !canPage) {
    body = (
      <Typography level="body-xs" textColor="text.tertiary" sx={noteSx} data-testid="bob-history-empty">
        {tab === 'favorites' ? 'No favorites yet.' : tab === 'archived' ? 'Nothing archived.' : 'No reads yet.'}
      </Typography>
    );
  } else {
    body = (
      <WindowedRows
        items={shown}
        onNearEnd={canPage ? loadOlder : undefined}
        renderRow={row => (
          <HistoryRow
            row={row}
            reading={readingIds.has(bobHistoryRowId(row))}
            selected={isOpen(row)}
            menuOpen={menu !== null && bobHistoryRowId(menu.row) === bobHistoryRowId(row)}
            navigationDisabled={navigationDisabled}
            onOpen={() => onOpen(row)}
            onMenu={element => {
              anchor.current = element;
              setMenu(open => (open && bobHistoryRowId(open.row) === bobHistoryRowId(row) ? null : { row, list }));
            }}
          />
        )}
        footer={
          canPage && (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              fullWidth
              loading={current.loadingMore}
              onClick={loadOlder}
              data-testid="bob-history-older-btn"
            >
              Show older reads
            </Button>
          )
        }
      />
    );
  }

  return (
    <Stack
      sx={{
        ...bobScopeVars(mode),
        width: '16rem',
        flexShrink: 0,
        minHeight: 0,
        bgcolor: 'background.level1',
        borderRight: '1px solid',
        borderColor: 'divider',
      }}
      data-testid="bob-history"
    >
      <Stack direction="row" alignItems="center" sx={{ px: 2, pt: 1.25, pb: 1 }}>
        <Typography level="title-sm" sx={{ flex: 1 }}>
          History
        </Typography>
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label="Refresh history"
          onClick={() => void load(list)}
          data-testid="bob-history-refresh-btn"
        >
          <ReloadIcon />
        </IconButton>
      </Stack>
      <ButtonGroup
        size="sm"
        variant="plain"
        sx={{
          px: 1.5,
          pb: 1,
          gap: 0.5,
          '--ButtonGroup-separatorSize': '0px',
          '--ButtonGroup-radius': BOB_RADIUS.md,
        }}
        aria-label="History lists"
      >
        {TABS.map(item => (
          <Button
            key={item.tab}
            variant={tab === item.tab ? 'soft' : 'plain'}
            color="neutral"
            sx={{ fontSize: '0.8125rem', fontWeight: 500, color: 'text.primary', borderRadius: BOB_RADIUS.md }}
            aria-pressed={tab === item.tab}
            onClick={() => setTab(item.tab)}
            data-testid={`bob-history-tab-${item.tab}`}
          >
            {item.label}
          </Button>
        ))}
      </ButtonGroup>
      {notice && (
        <Alert
          size="sm"
          color="warning"
          variant="soft"
          sx={{ mx: 1.5, mb: 1, fontSize: '0.75rem', color: 'text.tertiary' }}
          data-testid="bob-history-notice"
          endDecorator={
            <IconButton
              size="sm"
              variant="plain"
              color="warning"
              aria-label="Dismiss"
              onClick={() => setNotice(null)}
              data-testid="bob-history-notice-close-btn"
            >
              <CloseIcon />
            </IconButton>
          }
        >
          {notice}
        </Alert>
      )}
      {body}
      <Menu
        open={menu !== null}
        ref={menuRef}
        anchorEl={anchor.current}
        placement="bottom-end"
        size="sm"
        variant="outlined"
        data-testid="bob-history-menu"
        sx={{ minWidth: '12rem', zIndex: 1300, borderRadius: BOB_RADIUS.button }}
      >
        {menu &&
          !menuIsReading && [
            menuItem(
              menu.row.favorite ? 'Remove from favorites' : 'Add to favorites',
              () => void change(menu.row, menu.list, { favorite: !menu.row.favorite }),
              'bob-history-menu-favorite',
              <StarIcon filled={menu.row.favorite} />
            ),
            <ListDivider key="bob-history-menu-divider" />,
            menuItem(
              'Rename',
              () => setRenaming({ row: menu.row, list: menu.list, value: menu.row.label ?? '', error: null }),
              'bob-history-menu-rename',
              <PenIcon />
            ),
            menuItem(
              menu.list === 'archived' ? 'Unarchive' : 'Archive',
              () => void change(menu.row, menu.list, { archived: menu.list !== 'archived' }),
              'bob-history-menu-archive',
              <ArchiveIcon />
            ),
          ]}
        {menu &&
          menuItem(
            'Delete',
            () => setDeleting({ row: menu.row, list: menu.list }),
            'bob-history-menu-delete',
            <TrashIcon />,
            true
          )}
      </Menu>
      {renaming && (
        <Modal open onClose={() => setRenaming(null)}>
          <ModalDialog
            data-testid="bob-history-rename-dialog"
            sx={{ width: '26rem', maxWidth: '100%', borderRadius: BOB_RADIUS.lg }}
          >
            <DialogTitle>Rename</DialogTitle>
            <form onSubmit={saveName} noValidate>
              <DialogContent>
                <FormControl error={!!renaming.error}>
                  <Input
                    autoFocus
                    value={renaming.value}
                    placeholder={rowTitle({ ...renaming.row, label: null } as BobHistoryRow)}
                    onChange={event => setRenaming({ ...renaming, value: event.target.value, error: null })}
                    slotProps={{ input: { 'data-testid': 'bob-history-rename-input', 'aria-label': 'Name' } }}
                  />
                  <FormHelperText data-testid="bob-history-rename-help">
                    {renaming.error ?? 'Leave it empty to show the site instead.'}
                  </FormHelperText>
                </FormControl>
              </DialogContent>
              <DialogActions>
                <Button type="submit" data-testid="bob-history-rename-save-btn">
                  Save
                </Button>
                <Button variant="plain" color="neutral" onClick={() => setRenaming(null)}>
                  Cancel
                </Button>
              </DialogActions>
            </form>
          </ModalDialog>
        </Modal>
      )}
      {deleting && (
        <Modal open onClose={() => setDeleting(null)}>
          <ModalDialog
            data-testid="bob-history-delete-dialog"
            sx={{ width: '26rem', maxWidth: '100%', borderRadius: BOB_RADIUS.lg }}
          >
            <DialogTitle>Delete this report?</DialogTitle>
            <DialogContent data-testid="bob-history-delete-text">
              {deleting.row.signedIn === true
                ? `${rowTitle(deleting.row)} will be removed. Bob also requests deletion of the pages uploaded for this signed-in read.`
                : `${rowTitle(deleting.row)} is removed for good, here and on the web.`}
            </DialogContent>
            <DialogActions>
              <Button
                color="danger"
                onClick={() => {
                  const target = deleting;
                  setDeleting(null);
                  void remove(target.row, target.list);
                }}
                data-testid="bob-history-delete-confirm-btn"
              >
                Delete
              </Button>
              <Button variant="plain" color="neutral" onClick={() => setDeleting(null)}>
                Cancel
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
      )}
    </Stack>
  );
}
