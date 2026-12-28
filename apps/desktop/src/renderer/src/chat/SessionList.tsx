import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { flushSync } from 'react-dom';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import Chip from '@mui/joy/Chip';
import Divider from '@mui/joy/Divider';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import List from '@mui/joy/List';
import ListDivider from '@mui/joy/ListDivider';
import ListItem from '@mui/joy/ListItem';
import ListItemButton from '@mui/joy/ListItemButton';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { Theme } from '@mui/joy/styles';
import { keyframes } from '@mui/system';
import {
  awaitsWorktree,
  normalizeSessionTitle,
  SESSION_TITLE_MAX_LENGTH,
  type ChatSessionExportFormat,
  type ChatSessionMode,
  type ChatSessionStatus,
  type ChatSessionSummary,
  type OrchestratorLabel,
} from '@shared/chat';
import { useHasComposerDraft } from './composerDrafts';
import { useLocalHistory } from './localHistory';
import { MessageResultsSections, visibleMessageHits } from './MessageResultsSections';
import type { SessionCopyKind } from './useSessionCopy';
import { refLabel } from '@shared/githubRefs';
import { findSessionsByRef } from './sessionRefSearch';
import { prAttentionRank } from '@shared/prAttention';
import type { PrSummary } from '@shared/pullRequest';
import { titleMatches } from '@shared/sessionPage';
import { reviewStatusLabel, type ReviewStatus } from '@shared/reviewStatus';
import { reviewStatusForSession, useReviewRecords } from './reviewRecords';
import { pendingDecisionOf } from '@shared/orchestration';
import { sectionOf, type SidebarSection, type SidebarSectionsState } from '@shared/sidebarSections';
import { capRows, raisedRows, setGroupLimit, useGroupLimit } from './groupCap';
import {
  descendantsOf,
  groupSessions,
  type DateGroup,
  orderedSessions,
  parentHints,
  type CustomGroup,
  type ProjectGroup,
  type WebProjectGroup,
} from './grouping';
import { ImportedBadge } from './ImportedBadge';
import { RowWindowSpacer } from './RowWindowSpacer';
import { useRowWindow, windowRows } from './rowWindow';
import { SessionListFooter, type SessionListPaging } from './SessionListFooter';
import { withRows } from './sessionPages';
import { NO_SESSION_MATCHES, useSessionSearch, type SessionSearchFn } from './useSessionSearch';
import { useImportedInline } from './importedInline';
import { useLocalToday } from './useLocalToday';
import { usePrAttentionSort } from './prAttentionSort';
import { keepMenuOpen } from './keepMenuOpen';
import { MenuShortcut, onMenuShortcutKeyDown } from './menuShortcuts';
import {
  CopyMarkdownItem,
  SessionExportEntryItem,
  SessionExportMenuItems,
  useExportViewFocus,
} from './SessionExportMenuItems';
import { MessageSessionDialog } from './MessageSessionDialog';
import { ShareChatDialog } from './ShareChatDialog';
import {
  AgentsIcon,
  ArrowLeftIcon,
  CheckIcon,
  ChevronIcon,
  MissionControlIcon,
  MoreIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
  SubSessionsIcon,
} from './icons';
import { foldedParents, toggleFolded, useFoldedParents, useNestedSessions } from './nestedSessions';
import { orchestratorLabels, toggledOrchestratorLabel } from '@shared/orchestratorLabels';
import { matchSessionShortcut } from './rail/shortcuts';
import { ResizeHandle } from './ResizeHandle';
import { SectionNameDialog, type SectionNameRequest } from './SectionNameDialog';
import { thinScrollbarSx } from './layout';
import { SessionBadge } from './SessionBadge';
import { WORKING_COLOR_VAR } from './sessionStatus';
import { PREPARING_WORKTREE } from './chipState';
import { SESSION_DRAG_TYPE } from './sessionDrag';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import { summaryHostId } from '../host/sessionDirectory';
import { HostBadge, HostListPlaceholder, HostProjectFrame, HostStaleNote } from './HostBadge';
import { HostNewMenu } from './HostNewMenu';
import type { HostListingState } from './useChat';
import { sessionCapabilities, useHostSessionCapabilities } from '../host/sessionCapabilities';
import { hostRegistry } from '../host/hostRegistry';
import { isMac } from './platform';
import { BulkDeleteDialog, type BulkDeleteRequest, type BulkDeleteSession } from './BulkDeleteDialog';
import { SelectionBar, type SelectionBusy } from './SelectionBar';
import {
  clampSidebarWidth,
  readSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  writeSidebarWidth,
} from './sidebarWidth';
import type { SidebarSectionActions } from './useSidebarSections';
import { ShowInTownItem } from './town/ShowInTownItem';
import { townTargetOf } from './town/townSessions';
import type { TownTarget } from '@shared/town';
import { useSidebarSelection } from './useSidebarSelection';
import { webNotebookIdOf, type WebProject, type WebProjectsState } from '@shared/webProjects';
import {
  AddToProjectEntry,
  AddToProjectItems,
  ProjectGroupRow,
  ProjectNameDialog,
  ProjectsLabel,
  ProjectsNote,
  ShareConfirmDialog,
} from './ProjectsSidebar';
import { shareConfirmSkipped, skipShareConfirm } from './useWebProjects';

const NO_HELD_HITS: ReadonlyMap<string, ChatSessionSummary> = new Map();

/**
 * Shared by every session list in the sidebar so the four of them cannot drift apart.
 * The height comes down through --ListItem-minHeight because that is what governs here:
 * a row is one line of 0.8125rem text, well under Joy's 2rem floor, so --ListItem-paddingY
 * never reaches it on its own. 28px still draws a band rather than a stripe and is still a
 * comfortable pointer target across the full 280px. --List-padding replaces the 0.25rem Joy
 * insets every list by, which also brings a row's content into line with the group header
 * above it - both now start 16px from the sidebar's edge.
 */
const SESSION_LIST_SX = {
  '--ListItem-radius': '6px',
  '--ListItem-minHeight': '28px',
  '--ListItem-paddingY': '2px',
  '--List-padding': '0px',
  gap: 0.25,
};

/** Both kinds of group header, so a project group and a plain label sit identically. */
const GROUP_HEADER_SX = { px: 1, pt: 1, pb: 0.25 };

/** Joy's sm IconButton, which is what the row's menu button is. */
const MENU_BUTTON_WIDTH = '2rem';

/**
 * Alpha only - the colour is immaterial - so the same declaration holds against the row's
 * default, hovered and selected backgrounds in either theme. A gradient Box laid over the
 * title would have to match each of those and would seam on the ones it got wrong.
 */
const TITLE_FADE = 'linear-gradient(to right, #000 calc(100% - 24px), transparent)';

/** A primary nav entry: leading icon, label, and whatever trailing affordance it needs. */
export function NavItem({
  icon,
  label,
  onClick,
  end,
  loading,
  testId,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  end?: ReactNode;
  loading?: boolean;
  testId: string;
}) {
  return (
    <Button
      fullWidth
      size="sm"
      variant="plain"
      color="neutral"
      loading={loading}
      startDecorator={icon}
      endDecorator={end}
      onClick={onClick}
      sx={{ justifyContent: 'flex-start', fontWeight: 'md', '--Button-gap': '10px' }}
      data-testid={testId}
    >
      <Box sx={{ flex: 1, textAlign: 'left' }}>{label}</Box>
    </Button>
  );
}

/**
 * px each level of sub-session steps in. With the list's 8px inset and a 14px badge, a parent's
 * badge is centred 15px in, and its rail drops from there to the child's badge one step right.
 */
const NEST_INDENT = 14;
/** Levels that still step right; a deeper session stays at this indent and wears a "level N" chip. */
const MAX_NEST_DEPTH = 3;
const BADGE_CENTER = 15;
/** The gap SESSION_LIST_SX leaves between rows, which a rail has to bridge to stay unbroken. */
const ROW_GAP = 2;
/** A step past outlinedBorder, which all but vanished against the sidebar in the dark theme. */
const RAIL_COLOR = 'rgba(var(--joy-palette-neutral-mainChannel) / 0.4)';
/** Where an elbow stops, 2px short of the child's 14px badge (which starts 8px into the row). */
const ELBOW_END = 6;
/** From a first child's top edge up to 1px under its parent's badge: the gap plus half a row less half a badge, less 1. */
const FIRST_RAIL_REACH = ROW_GAP + 14 / 2 - 1;

/**
 * Where a row sits in a tree of spawned sessions, and what hangs under it. Spread onto the row as
 * primitives rather than passed as an object, so the memoized row still compares by value.
 */
interface NestProps {
  /** 0, or absent, for a row that is no one's child. */
  nestDepth?: number;
  /** First of its siblings, whose rail starts at the parent's badge rather than its own top. */
  nestFirst?: boolean;
  /** Last of its siblings, so its rail turns into it instead of running on past it. */
  nestLast?: boolean;
  /**
   * One character per ancestor level above the parent's: '1' where that ancestor still has
   * siblings below, so its rail runs straight through this row.
   */
  nestGuides?: string;
  /** The real spawn depth when it is past MAX_NEST_DEPTH, so the row can say how deep it sits. */
  nestDeeper?: number;
  /** Sessions anywhere under this one; 0 or absent on a row with none. */
  subCount?: number;
  /** The loudest state among them, which the fold pill wears while they are folded away. */
  subActivity?: SubActivity;
  subFolded?: boolean;
  /** False while a search holds every branch open, when folding could not show. */
  subFoldable?: boolean;
  /** Title of the parent a spawned session is drawn away from, shown as "from X". */
  hintTitle?: string;
}

type SubActivity = 'needs-action' | 'processing' | undefined;

/**
 * The rails into a nested row: straight lines for every ancestor level still running, and a
 * rounded elbow from the parent's badge into this one. Drawn on the ListItem's pseudo-elements
 * so they cost no DOM, and outside the button so its hover and selected fill start at the indent.
 */
function railSx(depth: number, first: boolean, last: boolean, guides: string, heat: SubActivity, elbow: boolean) {
  const indent = depth * NEST_INDENT;
  const straight = [...guides].flatMap((guide, level) => (guide === '1' ? [level] : []));
  if (!last && elbow) straight.push(depth - 1);
  const line = `linear-gradient(${RAIL_COLOR}, ${RAIL_COLOR})`;
  // The elbow into a branch holding working or waiting sessions lights up in the fold pill's colours,
  // so a deep tree shows where the activity is, even folded, and every ancestor on the path glows.
  const elbowColor =
    heat === 'needs-action' ? 'var(--joy-palette-warning-400)' : heat === 'processing' ? WORKING_COLOR_VAR : RAIL_COLOR;
  return {
    marginInlineStart: `${indent}px`,
    // Above the button, so a selected or hovered row's fill does not paint over its own elbow.
    '&::before': straight.length > 0 && {
      content: '""',
      position: 'absolute',
      zIndex: 1,
      pointerEvents: 'none',
      top: -ROW_GAP,
      bottom: 0,
      left: -indent,
      width: indent,
      backgroundImage: straight.map(() => line).join(', '),
      backgroundSize: '1px 100%',
      backgroundRepeat: 'no-repeat',
      backgroundPosition: straight.map(level => `${level * NEST_INDENT + BADGE_CENTER}px 0`).join(', '),
    },
    // The first child reaches on up through the parent row to just under the parent's badge.
    '&::after': elbow && {
      content: '""',
      position: 'absolute',
      zIndex: 1,
      pointerEvents: 'none',
      top: -(first ? FIRST_RAIL_REACH : ROW_GAP),
      height: `calc(50% + ${first ? FIRST_RAIL_REACH : ROW_GAP}px)`,
      left: BADGE_CENTER - NEST_INDENT,
      width: NEST_INDENT - BADGE_CENTER + ELBOW_END,
      borderLeft: `1px solid ${elbowColor}`,
      borderBottom: `1px solid ${elbowColor}`,
      borderBottomLeftRadius: '7px',
      ...(heat === 'processing' && {
        animation: `${pulse} 1.2s ease-in-out infinite`,
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
      }),
    },
  };
}

const pulse = keyframes({ '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.35 } });

/**
 * The fold control on a parent row: a branch glyph and how many sessions hang under it. Folded,
 * it fills in, and takes on the colour of anything underneath that is working or waiting on the
 * user, so folding a busy tree away never hides that it needs attention.
 *
 * A mouse shortcut only, hidden from assistive tech: it sits inside the row's own button, and the
 * row already carries aria-expanded and folds on Left/Right, so a second control would be nested.
 */
function FoldPill({
  sessionId,
  count,
  activity,
  folded,
  foldable,
}: {
  sessionId: string;
  count: number;
  activity: SubActivity;
  folded: boolean;
  foldable: boolean;
}) {
  const color = activity === 'needs-action' ? 'warning' : activity === 'processing' ? 'primary' : 'neutral';
  const label = `${folded ? 'Show' : 'Hide'} ${count} sub-session${count === 1 ? '' : 's'}`;
  const toggle = (event: SyntheticEvent) => {
    event.stopPropagation();
    toggleFolded(sessionId);
  };
  return (
    <Box
      component="span"
      aria-hidden
      title={foldable ? label : undefined}
      onClick={foldable ? toggle : undefined}
      onDoubleClick={isolate}
      sx={{
        flexShrink: 0,
        display: 'inline-flex',
        alignItems: 'center',
        gap: '3px',
        height: 18,
        px: '5px',
        borderRadius: '9px',
        fontSize: '0.6875rem',
        fontVariantNumeric: 'tabular-nums',
        lineHeight: 1,
        cursor: foldable ? 'pointer' : 'default',
        transition: 'background-color 120ms, color 120ms',
        color: folded && activity ? `${color}.plainColor` : 'text.tertiary',
        bgcolor: folded ? `${color}.softBg` : 'transparent',
        '& svg': { transition: 'transform 160ms', transform: folded ? 'none' : 'rotate(90deg) scaleY(-1)' },
        '&:hover': foldable ? { bgcolor: `${color}.softHoverBg`, color: `${color}.softColor` } : undefined,
      }}
      data-testid="chat-session-fold-btn"
      data-folded={folded ? 'true' : 'false'}
      data-activity={activity}
    >
      <SubSessionsIcon size={12} />
      {count}
      {folded && activity && (
        <Box
          component="span"
          sx={{
            width: 5,
            height: 5,
            borderRadius: '50%',
            bgcolor: `${color}.solidBg`,
            animation: activity === 'processing' ? `${pulse} 1.2s ease-in-out infinite` : 'none',
            '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
          }}
        />
      )}
    </Box>
  );
}

/**
 * Marks an orchestrator's row with the composer's Orchestrate icon, so it reads apart from a session
 * that only nests plain sub-sessions. Named for assistive tech, since the badge beside it names only the status.
 */
function OrchestratorGlyph() {
  return (
    <Box
      component="span"
      role="img"
      aria-label="Orchestrator"
      title="Orchestrator"
      data-testid="chat-session-orchestrator-glyph"
      sx={{ display: 'grid', color: 'primary.plainColor', '& svg': { width: 13, height: 13 } }}
    >
      <AgentsIcon />
    </Box>
  );
}

type RowClickModifiers = Pick<MouseEvent, 'shiftKey' | 'metaKey' | 'ctrlKey'>;

/** The rows the sidebar draws right now, in order; folded, "Show more" and not yet scrolled-to rows are not among them. */
function drawnRowIds(root: HTMLElement | null): string[] {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]'),
    row => row.dataset.sessionId ?? ''
  ).filter(Boolean);
}

/** One object for the whole list, stable across renders, so a memoized row only redraws when its own data does. */
interface RowActions {
  /** Shift extends the multi-selection, the primary modifier toggles a row in it; plain opens. */
  select: (sessionId: string, modifiers?: RowClickModifiers) => void;
  /** Puts the row in the multi-selection, or takes it out. */
  toggleSelected: (sessionId: string) => void;
  bulkArchive: () => void;
  /** Moves every selected chat a section can take; null takes them out of their sections. */
  batchMove: (sectionId: string | null) => void;
  /** Opens the name dialog for a section the selected chats will be moved into. */
  batchNewSection: () => void;
  clearSelection: () => void;
  /** Absent leaves Delete out of the bulk menu. */
  bulkDelete?: () => void;
  remove: (sessionId: string) => void;
  togglePin: (session: ChatSessionSummary) => void;
  toggleArchived: (session: ChatSessionSummary) => void;
  setOrchestratorLabel: (session: ChatSessionSummary, label: OrchestratorLabel) => void;
  rename: (session: ChatSessionSummary, title: string) => void;
  exportAs: (session: ChatSessionSummary, format: ChatSessionExportFormat) => void;
  /** Absent hides the Copy items; see useSessionCopy. */
  copy?: (session: ChatSessionSummary, kind: SessionCopyKind) => void;
  /** Absent while the Town is not offered. */
  showInTown?: (target: TownTarget) => void;
  /** Opens the dialog that sends a message into this session without opening it. */
  message: (session: ChatSessionSummary) => void;
  /** Opens the share dialog, held by the list so a row redrawing under it cannot close it. */
  share: (session: ChatSessionSummary) => void;
  /** Null takes the session out of its section. */
  moveToSection: (sessionId: string, sectionId: string | null) => void;
  /** Opens the name dialog for a section the session will be moved into. */
  requestNewSection: (sessionId: string) => void;
  /** A row was picked up to drag into, or out of, a section; null when the drag ends. */
  drag: (sessionId: string | null) => void;
  /** Asks the share confirm (unless skipped for that project), then adds the chat. */
  addToProject: (sessionId: string, project: WebProject) => void;
  removeFromProject: (sessionId: string, project: WebProject) => void;
  /** Opens the New project dialog for a project the chat will be added to. */
  requestNewProject: (sessionId: string) => void;
}

interface RowProps extends NestProps {
  session: ChatSessionSummary;
  selected: boolean;
  status: ChatSessionStatus;
  pr: PrSummary | undefined;
  /** A review sub-session's outcome on GitHub; see shared/reviewStatus. */
  review?: ReviewStatus;
  /** Every user section, for the Move to menu. The state's own array, so it is stable between changes. */
  userSections: readonly SidebarSection[];
  sectionId: string | undefined;
  actions: RowActions;
  /** Set on a search result found by issue or PR number: what it matched, e.g. `PR #1234`. */
  refChip?: string;
  /** Marks the session as an orchestrator (orchestratorLabels), apart from one that only nests sub-sessions. */
  orchestrator?: boolean;
  /** What the automatic rule alone says, so the menu clears an override rather than setting a redundant one. */
  orchestratorAutomatic?: boolean;
  /** Badge a remote session's host on the row; off inside a project group, whose header carries it. */
  showHost?: boolean;
  /** A multi-selection exists, so every row shows its checkbox and Space toggles the row. */
  selecting?: boolean;
  /** In the multi-selection, which is apart from `selected`, the open session. */
  checked?: boolean;
  /** One of two or more selected rows, whose menu then acts on all of them. */
  bulk?: boolean;
  /** How many chats are selected, for the bulk menu's labels. */
  batchCount?: number;
  /** Selected chats a section can take (not pinned, not archived); Move is disabled at 0. */
  batchMovable?: number;
  /**
   * The account's Bike4Mind projects, for the Add to project menu; absent (Code, sync off, signed
   * out) leaves the item out. The catalog's own array, so it is stable between changes.
   */
  projects?: readonly WebProject[];
  /** The project this chat is in. */
  projectId?: string;
  /** Changes when the share dialog hands this row's chat to Export: the row opens its Export view. */
  exportRequestAt?: number;
  /** Selected chats the bulk Archive/Unarchive item would change. */
  batchArchivable?: number;
  /** Every selected session is archived, so the bulk menu offers Unarchive. */
  bulkUnarchive?: boolean;
}

/** Shown in place of the main menu items, not as a flyout: Joy has no nested menu. */
function MoveToItems({
  userSections,
  sectionId,
  onPick,
  onNew,
  onBack,
}: {
  userSections: readonly SidebarSection[];
  sectionId: string | undefined;
  /** Null takes the chat out of its section. */
  onPick: (sectionId: string | null) => void;
  onNew: () => void;
  onBack: (event: SyntheticEvent) => void;
}) {
  const current = userSections.find(section => section.id === sectionId);
  return (
    <>
      <MenuItem onClick={onBack} data-testid="chat-move-back-btn">
        <ListItemDecorator>
          <ArrowLeftIcon />
        </ListItemDecorator>
        Move to section
      </MenuItem>
      <ListDivider />
      {userSections.map(section => (
        <MenuItem
          key={section.id}
          selected={section.id === sectionId}
          onClick={() => onPick(section.id)}
          data-testid="chat-move-to-section-btn"
          data-section-id={section.id}
        >
          <ListItemDecorator>{section.id === sectionId && <CheckIcon />}</ListItemDecorator>
          {section.name}
        </MenuItem>
      ))}
      {current && (
        <MenuItem onClick={() => onPick(null)} data-testid="chat-move-remove-btn">
          <ListItemDecorator />
          Remove from {current.name}
        </MenuItem>
      )}
      {userSections.length > 0 && <ListDivider />}
      <MenuItem onClick={onNew} data-testid="chat-move-new-section-btn">
        <ListItemDecorator>
          <PlusIcon />
        </ListItemDecorator>
        New section
      </MenuItem>
    </>
  );
}

function BulkItems({
  count,
  movable,
  archivable,
  unarchive,
  actions,
  onMove,
}: {
  count: number;
  movable: number;
  archivable: number;
  unarchive: boolean;
  actions: RowActions;
  onMove: (event: SyntheticEvent) => void;
}) {
  return (
    <>
      <MenuItem
        onClick={actions.bulkArchive}
        data-testid="chat-bulk-archive-btn"
        data-shortcut="A"
        aria-keyshortcuts="A"
      >
        <Box
          sx={{ flex: 1 }}
        >{`${unarchive ? 'Unarchive' : 'Archive'} ${archivable} ${archivable === 1 ? 'chat' : 'chats'}`}</Box>
      </MenuItem>
      <MenuItem
        onClick={onMove}
        disabled={movable === 0}
        data-testid="chat-bulk-move-btn"
        data-shortcut="M"
        aria-keyshortcuts="M"
      >
        <Box sx={{ flex: 1 }}>{`Move ${movable} to section`}</Box>
        <ChevronIcon open={false} />
      </MenuItem>
      <MenuItem onClick={actions.clearSelection} data-testid="chat-bulk-clear-btn">
        Clear selection
      </MenuItem>
      {actions.bulkDelete && (
        <>
          <ListDivider />
          <MenuItem
            color="danger"
            onClick={actions.bulkDelete}
            data-testid="chat-bulk-delete-btn"
            data-shortcut="D"
            aria-keyshortcuts="D"
          >
            <Box sx={{ flex: 1 }}>{`Delete ${count} chats`}</Box>
          </MenuItem>
        </>
      )}
    </>
  );
}

/**
 * Whether the title is wider than the box drawing it. Watched rather than measured once:
 * the row takes 2rem away from the title when its menu button appears and hands it back
 * when it goes, so the answer changes without the text changing.
 */
function useTitleClipped(title: string, editing: boolean) {
  const ref = useRef<HTMLElement>(null);
  const [clipped, setClipped] = useState(false);

  // `editing` is a dependency because the title node is replaced by the input and comes back
  // as a new node, which the old observer is not watching.
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    // Both sides are whole pixels, so a box holding its text exactly can still report one
    // more than it fits; a title over by a single pixel is not worth fading.
    const measure = () => setClipped(node.scrollWidth - node.clientWidth > 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [title, editing]);

  return { ref, clipped };
}

/** Swallowed so the row underneath neither opens the session nor sees the keys as its own. */
const isolate = (event: SyntheticEvent) => event.stopPropagation();

/**
 * The title as an input, for renaming in place. Enter and blur save, Escape cancels; an empty,
 * blank or unchanged name saves nothing.
 *
 * Keydown stops here, which is also what keeps SessionList's window-level Cmd shortcuts away
 * while typing: React's handler runs at the root, before the event reaches window.
 *
 * Focus and blur stop here too: the input sits inside the row's ListItemButton, which would take
 * the input's focus as its own keyboard focus and keep its focus ring once the input unmounts,
 * since an unmounted node sends no blur.
 */
function RenameInput({ title, onDone }: { title: string; onDone: (next: string | null) => void }) {
  const [draft, setDraft] = useState(title);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  // Enter unmounts the input, and some engines blur a focused node as it goes; one answer only.
  const finish = (next: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(next);
  };
  const save = () => {
    const next = normalizeSessionTitle(draft);
    finish(next && next !== title ? next : null);
  };

  return (
    <Input
      size="sm"
      value={draft}
      onChange={event => setDraft(event.target.value)}
      onFocus={isolate}
      onBlur={event => {
        event.stopPropagation();
        save();
      }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Enter') save();
        if (event.key === 'Escape') finish(null);
      }}
      onClick={isolate}
      onDoubleClick={isolate}
      onMouseDown={isolate}
      slotProps={{
        input: {
          ref: input,
          maxLength: SESSION_TITLE_MAX_LENGTH,
          'aria-label': 'Rename session',
          'data-testid': 'chat-session-rename-input',
        },
      }}
      sx={{
        flex: 1,
        minWidth: 0,
        // Shorter than Joy's sm floor so the row keeps its 28px height while editing.
        '--Input-minHeight': '22px',
        '--Input-paddingInline': '4px',
        '--Input-radius': '4px',
        fontSize: '0.8125rem',
      }}
    />
  );
}

const SessionRow = memo(function SessionRow({
  session,
  selected,
  status,
  pr,
  review,
  userSections,
  sectionId,
  actions,
  nestDepth = 0,
  nestFirst = false,
  nestLast = false,
  nestGuides = '',
  nestDeeper = 0,
  subCount = 0,
  subActivity,
  subFolded = false,
  subFoldable = true,
  hintTitle,
  refChip,
  orchestrator = false,
  orchestratorAutomatic = false,
  showHost = false,
  selecting = false,
  checked = false,
  bulk = false,
  batchCount = 0,
  batchMovable = 0,
  batchArchivable = 0,
  bulkUnarchive = false,
  projects,
  projectId,
  exportRequestAt,
}: RowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<'main' | 'move' | 'export' | 'project'>('main');
  const exportFocus = useExportViewFocus(menuView === 'export' ? 'export' : 'main');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (exportRequestAt === undefined) return;
    setMenuView('export');
    setMenuOpen(true);
  }, [exportRequestAt]);
  // Joy clicks a div button on Space's keyup; a Space that toggled the selection must not also open the row.
  const spaceToggled = useRef(false);
  const nestHeat: SubActivity =
    status === 'needs-action' || subActivity === 'needs-action'
      ? 'needs-action'
      : status === 'processing' || subActivity === 'processing'
        ? 'processing'
        : undefined;
  // Main pushes the project once the worktree exists, which is what ends this.
  const preparing = status === 'processing' && awaitsWorktree(session.project);
  const { ref: titleRef, clipped } = useTitleClipped(session.title, editing);
  // The open conversation's draft is in the composer in front of the user; only others are marked.
  const showDraft = useHasComposerDraft(session.id) && !selected && !editing;
  // Export and Copy as Markdown are Desktop's own calls, so only a local session offers them; Pin needs a host
  // that serves session actions.
  const hostId = summaryHostId(session);
  const { desktopChat, sessionActions } = useHostSessionCapabilities(hostId);
  const townTarget = actions.showInTown ? townTargetOf(session) : null;

  const onRenameDone = (next: string | null) => {
    setEditing(false);
    if (next) actions.rename(session, next);
  };

  return (
    <ListItem
      data-nest-depth={nestDepth || undefined}
      data-nest-guides={nestGuides || undefined}
      data-nest-heat={nestDepth > 0 ? nestHeat : undefined}
      onContextMenu={
        bulk
          ? event => {
              event.preventDefault();
              event.stopPropagation();
              setMenuOpen(true);
            }
          : undefined
      }
      sx={{
        ...(nestDepth > 0 && railSx(nestDepth, nestFirst, nestLast, nestGuides, nestHeat, nestDeeper === 0)),
        ...(editing
          ? { '--ListItem-endActionWidth': '0px' }
          : {
              // Hidden until the row is hovered, focused, or its own menu is open. Focus counts as
              // much as hover: revealing on hover alone would put the row's only actions out of
              // reach of the keyboard, and the open menu takes focus into a portal, so it has to
              // hold the row open by itself.
              '--row-actions-opacity': menuOpen ? 1 : 0,
              // Joy's own reservation for an endAction, which it otherwise pins at 2.5rem whether
              // the button is showing or not. Driven by the same three states as the opacity above,
              // so the title owns the whole row until there is actually a button to run under.
              '--ListItem-endActionWidth': menuOpen ? MENU_BUTTON_WIDTH : '0px',
              '&:hover, &:focus-within': {
                '--row-actions-opacity': 1,
                '--ListItem-endActionWidth': MENU_BUTTON_WIDTH,
              },
            }),
      }}
      endAction={
        // Gone while editing, not just hidden: closing the menu hands focus back to its button,
        // which would blur - and so save - the input the Rename item just opened.
        editing ? undefined : (
          <Box sx={{ opacity: 'var(--row-actions-opacity)', transition: 'opacity 120ms' }}>
            <Dropdown
              open={menuOpen}
              onOpenChange={(_event, open) => {
                setMenuOpen(open);
                // Every opening starts on the main items, wherever the last one was left.
                if (!open) setMenuView('main');
              }}
            >
              <MenuButton
                slots={{ root: IconButton }}
                slotProps={{
                  root: {
                    size: 'sm',
                    variant: 'plain',
                    color: 'neutral',
                    'aria-label': `Options for ${session.title}`,
                    'data-testid': 'chat-session-menu-btn',
                  },
                }}
              >
                <MoreIcon />
              </MenuButton>
              <Menu
                size="sm"
                placement="bottom-end"
                actions={exportFocus.actions}
                onItemsChange={exportFocus.onItemsChange}
                onKeyDown={onMenuShortcutKeyDown}
                sx={{ minWidth: 200 }}
              >
                {bulk && menuView === 'move' ? (
                  <MoveToItems
                    userSections={userSections}
                    sectionId={undefined}
                    onPick={actions.batchMove}
                    onNew={actions.batchNewSection}
                    onBack={event => {
                      keepMenuOpen(event);
                      setMenuView('main');
                    }}
                  />
                ) : bulk ? (
                  <BulkItems
                    count={batchCount}
                    movable={batchMovable}
                    archivable={batchArchivable}
                    unarchive={bulkUnarchive}
                    actions={actions}
                    onMove={event => {
                      keepMenuOpen(event);
                      setMenuView('move');
                    }}
                  />
                ) : menuView === 'export' ? (
                  <SessionExportMenuItems
                    onBack={event => {
                      keepMenuOpen(event);
                      setMenuView('main');
                    }}
                    onExport={format => actions.exportAs(session, format)}
                  />
                ) : menuView === 'project' && projects ? (
                  <AddToProjectItems
                    projects={projects}
                    currentId={projectId}
                    onPick={project => actions.addToProject(session.id, project)}
                    onRemove={project => actions.removeFromProject(session.id, project)}
                    onNew={() => actions.requestNewProject(session.id)}
                    onBack={event => {
                      keepMenuOpen(event);
                      setMenuView('main');
                    }}
                  />
                ) : menuView === 'move' ? (
                  <MoveToItems
                    userSections={userSections}
                    sectionId={sectionId}
                    onPick={next => actions.moveToSection(session.id, next)}
                    onNew={() => actions.requestNewSection(session.id)}
                    onBack={event => {
                      keepMenuOpen(event);
                      setMenuView('main');
                    }}
                  />
                ) : (
                  <>
                    {sessionActions && (
                      <MenuItem
                        onClick={() => actions.togglePin(session)}
                        data-testid="chat-pin-session-btn"
                        data-shortcut="P"
                        aria-keyshortcuts="P"
                      >
                        <Box sx={{ flex: 1 }}>{session.pinned ? 'Unpin' : 'Pin'}</Box>
                        <MenuShortcut letter="P" />
                      </MenuItem>
                    )}
                    <MenuItem
                      onClick={() => {
                        // Shut by hand: the Dropdown unmounts before it can report closing, and would
                        // otherwise come back open when editing ends.
                        setMenuOpen(false);
                        setEditing(true);
                      }}
                      data-testid="chat-rename-session-btn"
                      data-shortcut="R"
                      aria-keyshortcuts="R"
                    >
                      <Box sx={{ flex: 1 }}>Rename</Box>
                      <MenuShortcut letter="R" />
                    </MenuItem>
                    <MenuItem onClick={() => actions.toggleSelected(session.id)} data-testid="chat-session-select-btn">
                      {checked ? 'Deselect' : 'Select'}
                    </MenuItem>
                    <MenuItem
                      disabled={!!session.archived}
                      onClick={() => actions.message(session)}
                      data-testid="session-row-message-action"
                      data-shortcut="M"
                      aria-keyshortcuts="M"
                    >
                      <Box sx={{ flex: 1 }}>Message session...</Box>
                      <MenuShortcut letter="M" />
                    </MenuItem>
                    {townTarget && (
                      <ShowInTownItem
                        onShow={() => actions.showInTown?.(townTarget)}
                        testId="chat-session-show-in-town-btn"
                      />
                    )}
                    {desktopChat && (
                      <>
                        <MenuItem
                          onClick={() => actions.share(session)}
                          data-testid="chat-share-session-btn"
                          data-shortcut="S"
                          aria-keyshortcuts="S"
                        >
                          <Box sx={{ flex: 1 }}>Share...</Box>
                          <MenuShortcut letter="S" />
                        </MenuItem>
                        <SessionExportEntryItem onOpen={() => setMenuView('export')} testId="chat-export-session-btn" />
                        <MenuItem
                          onClick={() =>
                            actions.setOrchestratorLabel(
                              session,
                              toggledOrchestratorLabel(orchestrator, orchestratorAutomatic)
                            )
                          }
                          data-testid="chat-session-orchestrator-label-btn"
                          data-shortcut="O"
                          aria-keyshortcuts="O"
                        >
                          <Box sx={{ flex: 1 }}>
                            {orchestrator ? "Don't show as orchestrator" : 'Show as orchestrator'}
                          </Box>
                          <MenuShortcut letter="O" />
                        </MenuItem>
                      </>
                    )}
                    {actions.copy && (
                      <>
                        <ListDivider />
                        {desktopChat && (
                          <CopyMarkdownItem
                            onCopy={() => actions.copy?.(session, 'markdown')}
                            testId="chat-copy-session-markdown-btn"
                          />
                        )}
                        <MenuItem
                          onClick={() => actions.copy?.(session, 'id')}
                          data-testid="chat-copy-session-id-btn"
                          data-shortcut="C"
                          aria-keyshortcuts="C"
                        >
                          <Box sx={{ flex: 1 }}>Copy session ID</Box>
                          <MenuShortcut letter="C" />
                        </MenuItem>
                        <MenuItem
                          onClick={() => actions.copy?.(session, 'debug')}
                          data-testid="chat-copy-session-debug-btn"
                          data-shortcut="I"
                          aria-keyshortcuts="I"
                        >
                          <Box sx={{ flex: 1 }}>Copy debug info</Box>
                          <MenuShortcut letter="I" />
                        </MenuItem>
                      </>
                    )}
                    {!session.pinned && !session.archived && (
                      <>
                        <ListDivider />
                        {projects && (
                          <AddToProjectEntry
                            webChat={webNotebookIdOf(session) !== undefined}
                            onOpen={event => {
                              keepMenuOpen(event);
                              setMenuView('project');
                            }}
                          />
                        )}
                        <MenuItem
                          onClick={event => {
                            keepMenuOpen(event);
                            setMenuView('move');
                          }}
                          data-testid="chat-move-session-btn"
                        >
                          <Box sx={{ flex: 1 }}>Move to section</Box>
                          <ChevronIcon open={false} />
                        </MenuItem>
                      </>
                    )}
                    <ListDivider />
                    <MenuItem
                      onClick={() => actions.toggleArchived(session)}
                      data-testid="chat-archive-session-btn"
                      data-shortcut="A"
                      aria-keyshortcuts="A"
                    >
                      <Box sx={{ flex: 1 }}>{session.archived ? 'Unarchive' : 'Archive'}</Box>
                      <MenuShortcut letter="A" />
                    </MenuItem>
                    <MenuItem
                      color="danger"
                      onClick={() => actions.remove(session.id)}
                      data-testid="chat-delete-session-btn"
                      data-shortcut="D"
                      aria-keyshortcuts="D"
                    >
                      <Box sx={{ flex: 1 }}>Delete</Box>
                      <MenuShortcut letter="D" />
                    </MenuItem>
                  </>
                )}
              </Menu>
            </Dropdown>
          </Box>
        )
      }
    >
      <ListItemButton
        selected={selected}
        aria-current={selected ? 'true' : undefined}
        onClick={editing ? undefined : event => actions.select(session.id, event)}
        // Shift+click picks a range of rows, not the text between two clicks.
        onMouseDown={event => {
          if (event.shiftKey && !editing) event.preventDefault();
        }}
        aria-expanded={subCount > 0 ? !subFolded : undefined}
        onKeyDown={event => {
          if (editing) return;
          // Shift+Space always toggles; plain Space only once a selection exists, and opens the row otherwise.
          if (event.key === ' ' && event.target === event.currentTarget && (event.shiftKey || selecting)) {
            event.preventDefault();
            spaceToggled.current = true;
            actions.toggleSelected(session.id);
            return;
          }
          // A tree's own keys: right opens a folded parent, left folds an open one.
          if (subCount === 0 || !subFoldable) return;
          if (event.key === (subFolded ? 'ArrowRight' : 'ArrowLeft')) {
            event.preventDefault();
            toggleFolded(session.id);
          }
        }}
        onKeyUp={event => {
          if (event.key !== ' ' || !spaceToggled.current) return;
          spaceToggled.current = false;
          (event as typeof event & { defaultMuiPrevented?: boolean }).defaultMuiPrevented = true;
        }}
        // Not while renaming, or selecting text in the input would pick the whole row up.
        draggable={!editing}
        onDragStart={event => {
          // Pinned and archived rows are drawn outside the sections, so a filed one would vanish.
          if (session.pinned || session.archived) {
            event.preventDefault();
            return;
          }
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData(SESSION_DRAG_TYPE, session.id);
          actions.drag(session.id);
        }}
        onDragEnd={() => actions.drag(null)}
        sx={{
          // Paired with the opacity the button fades in on, so the title's edge travels with
          // the button instead of snapping the moment the pointer lands.
          transition: 'padding-inline-end 120ms',
          ...(checked && {
            bgcolor: 'primary.softBg',
            boxShadow: 'inset 2px 0 0 var(--joy-palette-primary-solidBg)',
            '&:hover': { bgcolor: 'primary.softHoverBg' },
          }),
        }}
        data-testid="chat-session-item"
        data-session-id={session.id}
        data-multi-selected={checked ? 'true' : undefined}
        data-session-status={status}
        data-session-pr-state={pr?.state}
      >
        <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0, width: '100%' }}>
          {/* One Stack child, so the glyph sits closer to the badge than the Stack's spacing would put it. */}
          <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: '6px' }}>
            {selecting ? (
              // Its own click only toggles; reaching the row's would open the session too.
              <Box sx={{ display: 'flex' }} onClick={event => event.stopPropagation()}>
                <Checkbox
                  size="sm"
                  checked={checked}
                  onChange={() => actions.toggleSelected(session.id)}
                  slotProps={{
                    checkbox: { sx: { borderRadius: '4px' } },
                    input: { tabIndex: -1, 'aria-label': `Select ${session.title}` },
                  }}
                  sx={{ '--Checkbox-size': '16px' }}
                  data-testid="chat-session-checkbox"
                />
              </Box>
            ) : (
              <SessionBadge
                status={status}
                pr={pr}
                outcome={session.lastOutcome}
                deciding={pendingDecisionOf(session.workerTask) !== undefined}
                label={review ? `${reviewStatusLabel(review)}, PR #${review.pr.number}` : undefined}
              />
            )}
            {orchestrator && <OrchestratorGlyph />}
          </Box>
          {editing ? (
            <RenameInput title={session.title} onDone={onRenameDone} />
          ) : (
            /* Between Joy's body-sm and body-xs: at body-xs the row matches its own group header,
               which is bold, so the header outweighs the content it labels. The weight is spelled
               out because Joy's body-xs level carries fontWeight md, which drew every title
               heavier than the rest of the sidebar - a title is content, not a heading. */
            <Typography
              ref={titleRef}
              level="body-xs"
              noWrap
              onDoubleClick={() => setEditing(true)}
              sx={{
                minWidth: 0,
                fontSize: '0.8125rem',
                fontWeight: 'normal',
                // noWrap brings an ellipsis with it; the mask replaces it. Only when the text
                // really is clipped - a fade over the last pixels of a short title reads as a
                // rendering fault.
                textOverflow: 'clip',
                ...(clipped && { WebkitMaskImage: TITLE_FADE, maskImage: TITLE_FADE }),
              }}
              data-testid="chat-session-title-text"
            >
              {session.title}
            </Typography>
          )}
          {showDraft && (
            <Typography
              level="body-xs"
              noWrap
              textColor="text.tertiary"
              sx={{ flexShrink: 0, fontSize: '0.6875rem', fontStyle: 'italic' }}
              title="Unsent text in the composer"
              data-testid="chat-session-draft-marker"
            >
              Draft
            </Typography>
          )}
          {!editing && hintTitle && (
            <Typography
              level="body-xs"
              noWrap
              textColor="text.tertiary"
              sx={{ flexShrink: 1000, minWidth: 0, fontSize: '0.75rem', fontWeight: 'normal' }}
              title={`from ${hintTitle}`}
              data-testid="chat-session-parent-hint"
            >
              from {hintTitle}
            </Typography>
          )}
          {!editing && nestDeeper > 0 && (
            <Typography
              level="body-xs"
              noWrap
              textColor="text.tertiary"
              sx={{ flexShrink: 0, fontSize: '0.6875rem' }}
              title={`level ${nestDeeper + 1} of the tree`}
              data-testid="chat-session-depth-chip"
            >
              level {nestDeeper + 1}
            </Typography>
          )}
          {!editing && session.importOrigin && <ImportedBadge origin={session.importOrigin} />}
          {showHost && !editing && hostId !== LOCAL_HOST_ID && (
            // The badge opens the host panel: its clicks must not select the row, nor its arrows fold
            // it. Other keys pass, so the window's sidebar shortcuts still work from the badge.
            <Box
              sx={{ display: 'flex', flexShrink: 0 }}
              onClick={isolate}
              onKeyDown={event => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') event.stopPropagation();
              }}
            >
              <HostBadge hostId={hostId} />
            </Box>
          )}
          {refChip && !editing && (
            <Box sx={{ flex: 1, display: 'flex', justifyContent: 'flex-end' }}>
              <Chip size="sm" variant="soft" color="primary" sx={{ flexShrink: 0 }} data-testid="chat-session-ref-chip">
                {refChip}
              </Chip>
            </Box>
          )}
          {preparing && !editing && (
            <Typography
              level="body-xs"
              noWrap
              textColor="text.tertiary"
              sx={{ flexShrink: 0, fontSize: '0.75rem' }}
              data-testid="chat-session-preparing"
            >
              {PREPARING_WORKTREE}
            </Typography>
          )}
          {subCount > 0 && !editing && (
            // A spacer rather than margin-left: auto, which the Stack's own spacing overrides.
            <Box sx={{ flex: 1, display: 'flex', justifyContent: 'flex-end' }}>
              <FoldPill
                sessionId={session.id}
                count={subCount}
                activity={subActivity}
                folded={subFolded}
                foldable={subFoldable}
              />
            </Box>
          )}
        </Stack>
      </ListItemButton>
    </ListItem>
  );
});

function SectionLabel({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <Typography id={id} level="body-xs" textColor="text.tertiary" sx={{ ...GROUP_HEADER_SX, fontWeight: 'lg' }}>
      {children}
    </Typography>
  );
}

/**
 * Chat's unfiled conversations under Today / Yesterday / ... headers. The headers are plain text,
 * never focusable, so row navigation and Shift+click ranges (which read the drawn rows) run
 * straight across them. `divided` sets the date groups apart from the user's own groups above.
 */
function DateGroupLists({
  groups,
  divided,
  row,
}: {
  groups: readonly DateGroup[];
  divided: boolean;
  row: (session: ChatSessionSummary) => ReactNode[];
}) {
  const idPrefix = useId();
  if (groups.length === 0) return null;
  return (
    <>
      {divided && <Divider sx={{ my: 1 }} data-testid="sidebar-date-groups-divider" />}
      {groups.map(group => {
        const headerId = `${idPrefix}-${group.label.replace(/\s+/g, '-')}`;
        return (
          <Box key={group.label} data-testid="sidebar-date-group" data-group={group.label}>
            <SectionLabel id={headerId}>{group.label}</SectionLabel>
            <List size="sm" sx={SESSION_LIST_SX} aria-labelledby={headerId}>
              {group.sessions.flatMap(row)}
            </List>
          </Box>
        );
      })}
    </>
  );
}

function ProjectHeader({
  group,
  onCreateInProject,
}: {
  group: ProjectGroup;
  onCreateInProject: (group: ProjectGroup) => void;
}) {
  return (
    <Stack
      direction="row"
      sx={{ alignItems: 'center', gap: 0.25, ...GROUP_HEADER_SX }}
      data-testid="project-group-header"
    >
      <Tooltip title={group.directory} size="sm" variant="soft" placement="top-start">
        <Typography level="body-xs" noWrap sx={{ flex: 1, minWidth: 0, fontWeight: 'lg' }}>
          {group.name}
        </Typography>
      </Tooltip>
      {group.hostId !== LOCAL_HOST_ID && <HostBadge hostId={group.hostId} />}
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={`New session in ${group.name}`}
        onClick={() => onCreateInProject(group)}
        data-testid="project-new-btn"
      >
        <PlusIcon />
      </IconButton>
    </Stack>
  );
}

/**
 * A user section's header: its name, then a "+" for a new session in it and a menu to start one,
 * rename or delete it, both showing on hover like a row's. Double-clicking the name renames it, as
 * it does a session row's title.
 */
function CustomSectionHeader({
  section,
  onCreateSession,
  onRename,
  onDelete,
}: {
  section: SidebarSection;
  onCreateSession: (section: SidebarSection) => void;
  onRename: (section: SidebarSection) => void;
  onDelete: (section: SidebarSection) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <Stack
      direction="row"
      sx={{
        alignItems: 'center',
        gap: 0.25,
        ...GROUP_HEADER_SX,
        '--section-actions-opacity': menuOpen ? 1 : 0,
        '&:hover, &:focus-within': { '--section-actions-opacity': 1 },
      }}
      data-testid="sidebar-section-header"
    >
      <Typography
        level="body-xs"
        noWrap
        sx={{ flex: 1, minWidth: 0, fontWeight: 'lg' }}
        onDoubleClick={() => onRename(section)}
        data-testid="sidebar-section-name"
      >
        {section.name}
      </Typography>
      <Stack
        direction="row"
        sx={{ alignItems: 'center', opacity: 'var(--section-actions-opacity)', transition: 'opacity 120ms' }}
      >
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={`New session in section ${section.name}`}
          onClick={() => onCreateSession(section)}
          data-testid="sidebar-section-new-btn"
        >
          <PlusIcon />
        </IconButton>
        <Dropdown open={menuOpen} onOpenChange={(_event, open) => setMenuOpen(open)}>
          <MenuButton
            slots={{ root: IconButton }}
            slotProps={{
              root: {
                size: 'sm',
                variant: 'plain',
                color: 'neutral',
                'aria-label': `Options for section ${section.name}`,
                'data-testid': 'sidebar-section-menu-btn',
              },
            }}
          >
            <MoreIcon />
          </MenuButton>
          <Menu size="sm" placement="bottom-end">
            <MenuItem onClick={() => onCreateSession(section)} data-testid="sidebar-section-new-session-btn">
              New session
            </MenuItem>
            <MenuItem onClick={() => onRename(section)} data-testid="sidebar-section-rename-btn">
              Rename
            </MenuItem>
            {/* Only the section goes: its sessions fall back to where they were before. */}
            <MenuItem color="danger" onClick={() => onDelete(section)} data-testid="sidebar-section-delete-btn">
              Delete section
            </MenuItem>
          </Menu>
        </Dropdown>
      </Stack>
    </Stack>
  );
}

const SHOW_MORE_SX = {
  justifyContent: 'flex-start',
  minHeight: '28px',
  px: 1,
  '--Button-radius': '6px',
  fontSize: '0.8125rem',
  fontWeight: 'normal',
  // A step past text.tertiary, which is what the row titles already draw in.
  color: (theme: Theme) => theme.vars.palette.neutral[theme.palette.mode === 'dark' ? 500 : 400],
};

/** Statuses a row is never hidden behind "Show more" in: the user is waiting on it or it on them. */
const isLive = (status: ChatSessionStatus | undefined) => status === 'processing' || status === 'needs-action';

/** The loudest live status among `sessions`: the user waiting on one outranks one working. */
function loudestActivity(
  sessions: readonly ChatSessionSummary[],
  statuses: ReadonlyMap<string, ChatSessionStatus>
): SubActivity {
  let loudest: SubActivity;
  for (const session of sessions) {
    const status = statuses.get(session.id);
    if (status === 'needs-action') return status;
    if (status === 'processing') loudest = status;
  }
  return loudest;
}

/**
 * A group's rows, capped at GROUP_ROW_CAP with "Show more" below them. The active, live and
 * just-moved rows draw in place whatever the cap, and a row that has drawn past the cap keeps
 * drawing for the rest of the run. `uncapped` is set while a search is narrowing the list, which
 * then shows every match.
 */
function CappedSessionRows({
  groupKey,
  testIdPrefix,
  sessions,
  uncapped,
  activeId,
  statuses,
  revealId,
  row,
  descendants,
}: {
  groupKey: string;
  testIdPrefix: 'sidebar-project' | 'sidebar-section' | 'sidebar-web-project';
  sessions: ChatSessionSummary[];
  uncapped: boolean;
  activeId: string | null;
  statuses: ReadonlyMap<string, ChatSessionStatus>;
  /** A session just moved into this group, whose updatedAt slot may sit behind the cap. */
  revealId: string | null;
  row: (session: ChatSessionSummary) => ReactNode;
  /** What hangs under a row, which keeps the row in view whenever one of those would be kept. */
  descendants: (session: ChatSessionSummary) => readonly ChatSessionSummary[];
}) {
  const limit = useGroupLimit(groupKey);
  const capped = useMemo(() => {
    if (uncapped) return null;
    // Append-only and idempotent, so a repeat render (React may discard and re-run one) is harmless.
    const raised = raisedRows(groupKey);
    const kept = (session: ChatSessionSummary) =>
      session.id === activeId || isLive(statuses.get(session.id)) || session.id === revealId;
    const rows = capRows(
      sessions,
      limit,
      session => raised.has(session.id) || kept(session) || descendants(session).some(kept)
    );
    for (const session of rows.visible.slice(limit)) raised.add(session.id);
    return rows;
  }, [groupKey, sessions, uncapped, limit, activeId, revealId, statuses, descendants]);

  return (
    <>
      <List size="sm" sx={SESSION_LIST_SX}>
        {(capped?.visible ?? sessions).flatMap(row)}
      </List>
      {capped && capped.hidden > 0 && (
        <Button
          fullWidth
          size="sm"
          variant="plain"
          color="neutral"
          onClick={() => setGroupLimit(groupKey, capped.nextLimit)}
          sx={SHOW_MORE_SX}
          data-testid={`${testIdPrefix}-show-more-btn`}
        >
          Show more
        </Button>
      )}
    </>
  );
}

/**
 * The Chat sidebar's Bike4Mind projects and what it can do with them. Absent while web sync is
 * off or signed out, which draws no Projects block and no Add to project item.
 */
export interface SidebarWebProjects {
  state: Exclude<WebProjectsState, { status: 'off' }>;
  onRetry: () => void;
  /** Resolves to the new project's id, or null when it could not be made. */
  onCreate: (name: string, sessionId?: string) => Promise<string | null>;
  /** Resolve to whether the server took the change. */
  onAdd: (sessionId: string, projectId: string) => Promise<boolean>;
  onRemove: (sessionId: string, projectId: string) => Promise<boolean>;
  onNewChat: (projectId: string) => void;
  onOpenOnWeb: (projectId: string) => void;
}

const NO_PROJECTS: readonly WebProject[] = [];

/** A drawn session row, matched on its dataset so no id needs escaping into a selector. */
function sessionRowElement(root: HTMLElement | null, sessionId: string): HTMLElement | undefined {
  return Array.from(root?.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]') ?? []).find(
    row => row.dataset.sessionId === sessionId
  );
}

/** The row's ... button, where focus goes back after a menu flow ends in a dialog. */
function focusRowMenuButton(root: HTMLElement | null, sessionId: string): void {
  const row = sessionRowElement(root, sessionId);
  row?.closest('li')?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]')?.focus();
}

/** Where a dragged row would land: a section by id, or the default groups, out of any section. */
type DropTarget = { kind: 'section'; sectionId: string } | { kind: 'default' };

/** Rows a right-click in them should leave alone; the sidebar's own menu is for empty space. */
const OWN_CONTEXT_TARGETS = '[data-testid="chat-session-item"], input, textarea, [role="menu"]';

/**
 * The sidebar of the Chat and Code places: primary nav, a pinned section, then the sessions for
 * the current mode - Code sessions under a header per project, Chat sessions under date headers.
 *
 * Configuration (Customize, Models) and the account live in the rail's avatar menu, not here:
 * this column lists where the user works. New behaves identically in both modes.
 */
export function SessionList({
  sessions,
  mode,
  loading,
  activeId,
  statuses,
  prSummaries,
  unreadReplies,
  collapsed,
  onToggleCollapsed,
  onSelect,
  onCreate,
  onOpenMissionControl,
  onCreateInProject,
  onCreateInSection,
  onNewSessionOnHost,
  onAddProject,
  hostListings,
  onDelete,
  onDeleteMany,
  onArchiveMany,
  onTogglePin,
  onToggleArchived,
  onSetOrchestratorLabel,
  onRename,
  onExport,
  onCopySession,
  onShowInTown,
  renameError,
  onDismissRenameError,
  sectionError,
  onDismissSectionError,
  userSections,
  sectionActions,
  syncHints,
  paging,
  searchSessions,
  onTurnOnWebSync,
  onOpenMessageResult,
  signedIn,
  webProjects,
  revealRequest,
}: {
  sessions: ChatSessionSummary[];
  mode: ChatSessionMode;
  loading: boolean;
  activeId: string | null;
  /** What each session is doing, pushed from main. Absent means idle. */
  statuses: ReadonlyMap<string, ChatSessionStatus>;
  /** Each session's PR, pushed from main. Absent means no PR to show. */
  prSummaries: ReadonlyMap<string, PrSummary>;
  /** Sessions whose finished reply is unread, which ends a review child's run; see isReviewChildActive. */
  unreadReplies?: ReadonlySet<string>;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelect: (sessionId: string) => void;
  /** Opens a sidebar message-search hit with the chat's find bar filled with the query. */
  onOpenMessageResult?: (sessionId: string, query: string) => void;
  onCreate: () => void;
  /** Every orchestration at a glance (missionControl/MissionControl.tsx). */
  onOpenMissionControl?: () => void;
  /** New session in the project at `directory` on `hostId`; see ProjectGroup. */
  onCreateInProject: (hostId: string, directory: string) => void;
  /** Starts a Code session on a connected remote host; with it, the sidebar offers "New on a host". */
  onNewSessionOnHost?: (hostId: string) => void;
  /** Opens a draft in a folder the user chose on `hostId`. */
  onAddProject?: (hostId: string, directory: string) => void;
  /** Each host's listing state; a host still loading its first list shows placeholders rather than "no sessions". */
  hostListings?: ReadonlyMap<string, HostListingState>;
  /** New session that starts inside the user section with this id. */
  onCreateInSection: (sectionId: string) => void;
  onDelete: (sessionId: string) => void;
  /**
   * Deletes these sessions without asking again; the list has confirmed. Resolves to the ids that
   * were not deleted. Absent leaves Delete out of the batch actions.
   */
  onDeleteMany?: (requests: BulkDeleteRequest[]) => Promise<string[]>;
  /** Archives (or unarchives) each session not already that way; resolves to the ids that did not change. */
  onArchiveMany?: (sessions: ChatSessionSummary[], archive: boolean) => Promise<string[]>;
  onTogglePin: (session: ChatSessionSummary) => void;
  onToggleArchived: (session: ChatSessionSummary) => void;
  /** Overrides the row's orchestrator label; 'auto' hands it back to the automatic rule. */
  onSetOrchestratorLabel: (session: ChatSessionSummary, label: OrchestratorLabel) => void;
  onRename: (session: ChatSessionSummary, title: string) => void;
  /** Saves the session in `format`; the caller owns the save dialog and the result toast. */
  onExport: (session: ChatSessionSummary, format: ChatSessionExportFormat) => void;
  /** Copies a session's ID or debug info; absent leaves the Copy items out of the row menu. */
  onCopySession?: (session: ChatSessionSummary, kind: SessionCopyKind) => void;
  /** Absent while the Town is not offered. */
  onShowInTown?: (target: TownTarget) => void;
  /** Set when a rename was refused and rolled back; cleared by clicking it. */
  renameError?: string | null;
  onDismissRenameError?: () => void;
  sectionError?: string | null;
  onDismissSectionError?: () => void;
  /** The user's own sections and which sessions sit in them; see useSidebarSections. */
  userSections: SidebarSectionsState;
  sectionActions: SidebarSectionActions;
  /** The sidebar's sync hint; `fallback` is the plain empty-list line, for it to replace or keep. */
  syncHints?: (empty: boolean, fallback: ReactNode) => ReactNode;
  /** Set when `sessions` is the loaded pages of a longer list; the end of the list loads more. */
  paging?: SessionListPaging;
  /** Title search across the whole list, for matches no page has loaded yet. */
  searchSessions?: SessionSearchFn;
  /** Set when web sync is off, so a search can say web chats are not in it. */
  onTurnOnWebSync?: () => void;
  /** Signing out clears the multi-selection. */
  signedIn?: boolean;
  /** Chat only; see SidebarWebProjects. */
  webProjects?: SidebarWebProjects;
  /** Expands the chat's project and scrolls its row into view (the header breadcrumb); `at` makes a repeat count. */
  revealRequest?: { sessionId: string; at: number };
}) {
  const [query, setQuery] = useState('');
  const reviewRecords = useReviewRecords();
  const reviewOf = (session: ChatSessionSummary) =>
    reviewStatusForSession(reviewRecords.get(session.id), session, statuses.get(session.id), unreadReplies);
  const remoteMatches = useSessionSearch(query, searchSessions);
  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  const localHistory = useLocalHistory(query, mode);
  // Declared above the collapsed early return, so collapsing and re-expanding comes back
  // to the width the user set rather than to the default.
  const [width, setWidth] = useState(readSidebarWidth);
  const [dragging, setDragging] = useState(false);

  // Sessions the query names by issue or PR number. They head the results, so they are left out
  // of the title matches below rather than listed twice.
  const refHits = useMemo(
    () =>
      findSessionsByRef(
        query,
        sessions.filter(session => session.mode === mode),
        prSummaries
      ),
    [sessions, mode, query, prSummaries]
  );

  // Loaded rows first (they carry any local edit), then the host's matches from unloaded pages.
  const matching = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return sessions;
    const hitIds = new Set(refHits.map(hit => hit.session.id));
    const matches = (session: ChatSessionSummary) =>
      !hitIds.has(session.id) && session.title.toLowerCase().includes(needle);
    return withRows(sessions.filter(matches), remoteMatches.sessions.filter(matches));
  }, [sessions, query, refHits, remoteMatches]);

  const searchInput = useRef<HTMLInputElement>(null);
  const [focusRequest, setFocusRequest] = useState(0);

  const [archivedOpen, setArchivedOpen] = useState(false);
  const [importedOpen, setImportedOpen] = useState(false);
  const [importedInline] = useImportedInline();
  const [nested] = useNestedSessions();
  const sortByAttention = usePrAttentionSort(state => state.sortByAttention);
  // Only a dependency while the sort is on, so PR updates do not regroup the default sidebar.
  const rankedPrs = sortByAttention ? prSummaries : null;
  const foldedIds = useFoldedParents();

  // `section` is set when the right-click landed in a user section, which then offers a new session in
  // it and a rename.
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; section?: SidebarSection } | null>(null);
  const [draggedSession, setDraggedSession] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [revealId, setRevealId] = useState<string | null>(null);
  const dragFrame = useRef(0);
  const [nameRequest, setNameRequest] = useState<SectionNameRequest | null>(null);
  const projectsOn = mode === 'chat' && !!webProjects;
  const projectList = projectsOn && webProjects.state.status === 'ready' ? webProjects.state.projects : NO_PROJECTS;
  const [openProjects, setOpenProjects] = useState<ReadonlySet<string>>(() => new Set());
  const [shareRequest, setShareRequest] = useState<{ sessionId: string; project: WebProject } | null>(null);
  const [projectNameRequest, setProjectNameRequest] = useState<{ sessionId?: string } | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectDrop, setProjectDrop] = useState<string | null>(null);
  const [messageTarget, setMessageTarget] = useState<ChatSessionSummary | null>(null);
  const [shareTarget, setShareTarget] = useState<ChatSessionSummary | null>(null);
  const [exportRequest, setExportRequest] = useState<{ sessionId: string; at: number } | null>(null);
  const exportRequestFor = (sessionId: string) =>
    exportRequest?.sessionId === sessionId ? exportRequest.at : undefined;
  // Selected title-search hits from pages not loaded yet, so a query change does not drop them.
  const [heldHits, setHeldHits] = useState<ReadonlyMap<string, ChatSessionSummary>>(NO_HELD_HITS);
  const knownIds = useMemo(
    () => new Set([...sessions, ...matching].map(session => session.id).concat([...heldHits.keys()])),
    [sessions, matching, heldHits]
  );
  const {
    selected: selection,
    toggle: toggleSelected,
    extendTo: extendSelection,
    setAll: selectAll,
    keepOnly: keepSelected,
    clear: clearSelection,
  } = useSidebarSelection({ mode, signedIn, knownIds });
  const sidebarRoot = useRef<HTMLDivElement>(null);
  const [bulkDeleteTargets, setBulkDeleteTargets] = useState<BulkDeleteSession[] | null>(null);
  const [bulkDeleteHidden, setBulkDeleteHidden] = useState(0);
  // After a failed bulk delete the retry keeps worktrees by default, as the single delete does.
  const [bulkDeleteKeepWorktree, setBulkDeleteKeepWorktree] = useState(false);
  const [batchBusy, setBatchBusy] = useState<SelectionBusy>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  // A held hit goes when it is unselected, loads into the list, or an uncapped host reply for a
  // query its title matches leaves it out (the chat was removed). A reply missing a host is not
  // proof of removal.
  useEffect(() => {
    setHeldHits(current => {
      const loaded = new Set(sessions.map(session => session.id));
      const settled =
        query.trim() !== '' &&
        remoteMatches !== NO_SESSION_MATCHES &&
        !remoteMatches.partial &&
        remoteMatches.sessions.length >= remoteMatches.total;
      const replied = new Set(remoteMatches.sessions.map(session => session.id));
      const next = new Map<string, ChatSessionSummary>();
      for (const [id, hit] of current) {
        if (!selection.has(id) || loaded.has(id)) continue;
        if (settled && !replied.has(id) && titleMatches(hit, query)) continue;
        next.set(id, hit);
      }
      for (const session of matching) {
        if (selection.has(session.id) && !loaded.has(session.id)) next.set(session.id, session);
      }
      const same = next.size === current.size && [...next.keys()].every(id => current.has(id));
      return same ? current : next;
    });
  }, [sessions, matching, selection, query, remoteMatches]);
  // Every selected session, drawn or not: a search that hides a selected row leaves it selected.
  const selectedSessions = useMemo(() => {
    const byId = new Map([...heldHits.values(), ...sessions, ...matching].map(session => [session.id, session]));
    return [...byId.values()].filter(session => selection.has(session.id));
  }, [heldHits, sessions, matching, selection]);
  const [allDrawnSelected, setAllDrawnSelected] = useState(false);
  const requestRename = (section: SidebarSection) =>
    setNameRequest({ kind: 'rename', sectionId: section.id, currentName: section.name });

  const searching = query.trim() !== '';
  const today = useLocalToday();
  const sections = useMemo(() => {
    // A search lists matches flat: a tree would hide a match inside a parent that did not match.
    const attentionRank = rankedPrs
      ? (session: ChatSessionSummary) => prAttentionRank(rankedPrs.get(session.id))
      : undefined;
    const grouped = groupSessions(
      matching,
      mode,
      userSections,
      importedInline,
      nested && !searching,
      attentionRank,
      today,
      projectList
    );
    // An empty section or project under a search is only noise; with no query it stays so it can be found.
    return searching
      ? {
          ...grouped,
          custom: grouped.custom.filter(group => group.sessions.length > 0),
          webProjects: grouped.webProjects.filter(group => group.sessions.length > 0),
        }
      : grouped;
  }, [matching, mode, userSections, searching, importedInline, nested, rankedPrs, today, projectList]);

  // A search shows every matching project open; otherwise a project shows its chats when expanded.
  const isProjectOpen = useCallback(
    (projectId: string) => searching || openProjects.has(projectId),
    [searching, openProjects]
  );
  const expandProject = useCallback((projectId: string) => {
    setOpenProjects(current => (current.has(projectId) ? current : new Set(current).add(projectId)));
  }, []);
  const projectOfSession = useMemo(() => {
    const byId = new Map<string, WebProject>();
    for (const group of sections.webProjects) for (const session of group.sessions) byId.set(session.id, group.project);
    return byId;
  }, [sections.webProjects]);
  // The Add to project menu lists projects in the order the sidebar draws them; a search's hidden ones go last.
  // Keyed on the order itself, so a session update that leaves it alone does not redraw every memoised row.
  const projectOrder = sections.webProjects.map(group => group.project.id).join('\n');
  const menuProjects = useMemo(() => {
    const rank = new Map(projectOrder.split('\n').map((id, index) => [id, index]));
    const at = (project: WebProject) => rank.get(project.id) ?? Number.MAX_SAFE_INTEGER;
    return [...projectList].sort((a, b) => at(a) - at(b));
  }, [projectOrder, projectList]);
  // The project holding the open chat opens with it, so the selection is never hidden in a fold.
  const activeProjectId = activeId ? projectOfSession.get(activeId)?.id : undefined;
  useEffect(() => {
    if (activeProjectId) expandProject(activeProjectId);
  }, [activeProjectId, expandProject]);

  // Strings, not the hint objects, reach the memoised rows, so an unrelated session update leaves them be.
  // No hints with nesting off: the setting brings back the plain flat list.
  const hints = useMemo(
    () => (nested ? parentHints(sessions, sections.children) : new Map<string, string>()),
    [nested, sessions, sections.children]
  );
  const orchestrators = useMemo(() => orchestratorLabels(sessions), [sessions]);

  const descendants = useMemo(() => {
    const cache = new Map<string, ChatSessionSummary[]>();
    return (session: ChatSessionSummary): ChatSessionSummary[] => {
      let found = cache.get(session.id);
      if (!found) cache.set(session.id, (found = descendantsOf(sections.children, session.id)));
      return found;
    };
  }, [sections]);

  // The open session's ancestors, as a key that only changes when the chain itself does, so a
  // fold the user makes later with the open session inside it is not undone by the next update.
  const activeAncestry = useMemo(() => {
    const parentOf = new Map<string, string>();
    for (const [parentId, children] of sections.children) {
      for (const child of children) parentOf.set(child.id, parentId);
    }
    const chain: string[] = [];
    for (let id = activeId && parentOf.get(activeId); id; id = parentOf.get(id)) chain.push(id);
    return chain.join('\n');
  }, [sections, activeId]);

  // Opening a sub-session from anywhere unfolds the branches it sits in, so it is never folded out
  // of sight. Cleared from the store rather than overridden, so the pill always shows what a click does.
  useEffect(() => {
    if (!activeAncestry) return;
    for (const id of activeAncestry.split('\n')) if (foldedParents().has(id)) toggleFolded(id);
  }, [activeAncestry]);

  // A fold gives way to a search, which would otherwise hide its own matches; the pill is inert
  // meanwhile, since a toggle could not show.
  const isFolded = useCallback((sessionId: string) => foldedIds.has(sessionId) && !searching, [foldedIds, searching]);
  // A remote host that has not listed yet and has no cached rows: there is nothing to draw, so
  // say it is loading instead of letting the list read as empty.
  const placeholderHosts = useMemo(() => {
    if (!hostListings || mode !== 'code') return [];
    const listed = new Set(sessions.map(summaryHostId));
    return [...hostListings]
      .filter(
        ([hostId, state]) =>
          hostId !== LOCAL_HOST_ID && !listed.has(hostId) && (state === 'loading' || state === 'pending')
      )
      .map(([hostId]) => hostId);
  }, [hostListings, mode, sessions]);
  const empty =
    placeholderHosts.length === 0 &&
    refHits.length === 0 &&
    sections.pinned.length === 0 &&
    sections.custom.length === 0 &&
    sections.webProjects.length === 0 &&
    sections.projects.length === 0 &&
    sections.loose.length === 0 &&
    sections.archived.length === 0 &&
    sections.imported.length === 0;
  const emptyLine = (
    <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1 }} data-testid="chat-sessions-empty">
      {mode === 'code' ? 'No Code sessions yet.' : 'No conversations yet.'}
    </Typography>
  );

  // Also open while it holds the open session, so clearing a search does not hide the selection.
  const importedShown = importedOpen || searching || sections.imported.some(session => session.id === activeId);
  const rowWindow = useRowWindow(mode);
  const unfiled = useMemo(() => {
    const rowsOf = (session: ChatSessionSummary): number =>
      isFolded(session.id)
        ? 1
        : (sections.children.get(session.id) ?? []).reduce((sum, child) => sum + rowsOf(child), 1);
    const groups: readonly DateGroup[] = sections.dated ?? [{ label: 'No project', sessions: sections.loose }];
    return windowRows(groups, rowWindow.limit, rowsOf);
  }, [sections, isFolded, rowWindow.limit]);

  /** Select all means every loaded row, so the ones the window left out are drawn first. */
  const selectAllRows = () => {
    flushSync(rowWindow.drawAll);
    selectAll(drawnRowIds(scrollRoot));
  };

  const ordered = useMemo(
    () => [
      ...refHits.map(hit => hit.session),
      ...orderedSessions(sections, {
        isOpen: sessionId => !isFolded(sessionId),
        includeImported: importedShown,
        isProjectOpen,
      }),
    ],
    [refHits, sections, importedShown, isFolded, isProjectOpen]
  );
  const messageHits = useMemo(
    () =>
      visibleMessageHits(
        localHistory.messages,
        new Set([...ordered.map(session => session.id), ...matching.map(session => session.id)])
      ),
    [localHistory.messages, ordered, matching]
  );
  const searchState = localHistory.messageSearch;
  const offerMessageSearch =
    searching && searchState && !searchState.explicit && !searchState.enabled && !searchState.nudgeDismissed;
  const messageResults = (titlesShown: boolean) => (
    <MessageResultsSections
      key={`${mode}\n${query.trim()}`}
      query={query.trim()}
      messages={messageHits}
      pages={localHistory.pages}
      titlesShown={titlesShown}
      settled={localHistory.settled}
      messagesSearched={searchState?.enabled === true}
      indexing={localHistory.indexing}
      onSelect={onSelect}
      onOpenMessageResult={onOpenMessageResult}
      onTurnOnMessageSearch={
        offerMessageSearch ? () => void localHistory.setMessageSearch({ enabled: true }) : undefined
      }
      onDismissNudge={
        offerMessageSearch ? () => void localHistory.setMessageSearch({ nudgeDismissed: true }) : undefined
      }
      messageSearchError={localHistory.messageSearchError}
      onTurnOnWebSync={mode === 'chat' ? onTurnOnWebSync : undefined}
    />
  );

  // Drawn rows are only known once they are in the DOM; setting the same value again is a no-op.
  // With nothing selected the bar is not mounted, so the DOM scan is skipped.
  useLayoutEffect(() => {
    if (selection.size === 0) {
      setAllDrawnSelected(false);
      return;
    }
    const rows = drawnRowIds(scrollRoot);
    setAllDrawnSelected(unfiled.hidden === 0 && rows.length > 0 && rows.every(id => selection.has(id)));
  });

  const selectionAllArchived = selectedSessions.length > 0 && selectedSessions.every(session => session.archived);
  const movableIds = selectedSessions
    .filter(session => !session.pinned && !session.archived)
    .map(session => session.id);
  const archivableIds = selectedSessions
    .filter(session => !!session.archived === selectionAllArchived)
    .map(session => session.id);
  // Guards every batch entry point (bar, row menu, drop): parallel moveSession writes race, and
  // the first batch to settle would otherwise re-enable the bar and drop the other's selection.
  const batchRunning = useRef(false);

  /** Keeps only the failures selected, so Try again acts on just those. */
  const runBatch = async (
    kind: NonNullable<SelectionBusy>,
    verb: string,
    ids: string[],
    run: () => Promise<string[]>
  ) => {
    if (ids.length === 0 || batchRunning.current) return;
    batchRunning.current = true;
    setBatchBusy(kind);
    setBatchError(null);
    let failed: string[];
    try {
      failed = await run();
    } catch (cause: unknown) {
      console.error(`Could not ${verb} the selected chats`, cause);
      failed = ids;
    }
    batchRunning.current = false;
    keepSelected(failed);
    setBatchBusy(null);
    if (failed.length > 0) setBatchError(`Could not ${verb} ${failed.length} of ${ids.length} chats. Try again.`);
    scrollRoot?.querySelector<HTMLElement>('[data-testid="chat-session-item"]')?.focus();
  };

  const archiveSelected = () => {
    const archive = !selectionAllArchived;
    const changing = selectedSessions.filter(session => !!session.archived !== archive);
    void runBatch('archive', archive ? 'archive' : 'unarchive', archivableIds, async () => {
      if (onArchiveMany) return onArchiveMany(changing, archive);
      for (const session of changing) onToggleArchived(session);
      return [];
    });
  };

  const moveSelected = (sectionId: string | null) => {
    const ids = movableIds.filter(id => (sectionOf(userSections, id) ?? null) !== sectionId);
    void runBatch('move', 'move', ids, () => sectionActions.moveMany(ids, sectionId));
  };

  // Host capabilities are read once at open, not subscribed: the sidebar should not re-render on every host push.
  const requestDeleteSelected = () => {
    if (!onDeleteMany || selectedSessions.length === 0 || batchRunning.current) return;
    const hosts = hostRegistry.entries();
    const drawn = new Set(drawnRowIds(scrollRoot));
    setBulkDeleteHidden(selectedSessions.filter(session => !drawn.has(session.id)).length);
    setBulkDeleteTargets(
      selectedSessions.map(session => ({
        id: session.id,
        title: session.title,
        webChat: session.importOrigin?.kind === 'b4m-web',
        inspect: sessionCapabilities(session, hosts).desktopChat,
      }))
    );
  };

  const deleteConfirmed = (targets: readonly BulkDeleteSession[], requests: BulkDeleteRequest[]) => {
    if (!onDeleteMany) return;
    // Same verb as the dialog: a mix with any local chat is a delete.
    const removeOnly = targets.every(session => session.webChat);
    void runBatch(
      'delete',
      removeOnly ? 'remove' : 'delete',
      requests.map(request => request.id),
      async () => {
        try {
          const failed = await onDeleteMany(requests);
          setBulkDeleteKeepWorktree(failed.length > 0);
          return failed;
        } catch (cause: unknown) {
          setBulkDeleteKeepWorktree(true);
          throw cause;
        }
      }
    );
  };

  const requestBatchSection = () => {
    if (batchRunning.current) return;
    setNameRequest({ kind: 'create', sessionIds: movableIds });
  };

  const [scrollTarget, setScrollTarget] = useState<{ sessionId: string; at: number } | null>(null);
  const revealInProject = (sessionId: string, projectId: string) => {
    setRevealId(sessionId);
    expandProject(projectId);
    setScrollTarget({ sessionId, at: Date.now() });
  };
  useEffect(() => {
    if (!scrollTarget) return;
    sessionRowElement(scrollRoot, scrollTarget.sessionId)?.scrollIntoView?.({ block: 'nearest' });
  }, [scrollTarget, scrollRoot, sections]);
  useEffect(() => {
    if (!revealRequest) return;
    const project = projectOfSession.get(revealRequest.sessionId);
    if (project) revealInProject(revealRequest.sessionId, project.id);
    // Only a new request reveals; the project list changing under an old one must not scroll again.
  }, [revealRequest]);

  const runProjectAdd = async (sessionId: string, project: WebProject, dontAskAgain = false): Promise<void> => {
    if (!webProjects) return;
    setProjectError(null);
    const added = await webProjects.onAdd(sessionId, project.id).catch(() => false);
    if (!added) {
      setProjectError(`Could not add the chat to ${project.name}. Try again.`);
      return;
    }
    if (dontAskAgain) skipShareConfirm(project.id);
    revealInProject(sessionId, project.id);
  };
  const requestProjectAdd = (sessionId: string, project: WebProject) => {
    if (shareConfirmSkipped(project.id)) void runProjectAdd(sessionId, project);
    else setShareRequest({ sessionId, project });
  };
  const removeFromProject = async (sessionId: string, project: WebProject) => {
    if (!webProjects) return;
    setProjectError(null);
    const removed = await webProjects.onRemove(sessionId, project.id).catch(() => false);
    if (!removed) setProjectError(`Could not remove the chat from ${project.name}. Try again.`);
    else setRevealId(sessionId);
  };
  const submitProjectName = async (name: string): Promise<boolean> => {
    if (!webProjects || !projectNameRequest) return false;
    const { sessionId } = projectNameRequest;
    const projectId = await webProjects.onCreate(name, sessionId);
    if (!projectId) return false;
    if (sessionId) revealInProject(sessionId, projectId);
    else expandProject(projectId);
    return true;
  };

  // Read inside the key handler so the listener is bound once rather than rebuilt on every
  // keystroke in the search box, which re-orders this list. The row actions read it for the
  // same reason: the shell hands down fresh callbacks on every render, and passing those to
  // the rows would redraw all of them each time.
  const latest = {
    archiveSelected,
    moveSelected,
    requestBatchSection,
    requestDeleteSelected,
    ordered,
    collapsed,
    activeId,
    sessions,
    matching,
    selection,
    scrollRoot,
    drawAllRows: rowWindow.drawAll,
    onSelect,
    onToggleCollapsed,
    onDelete,
    onDeleteMany,
    onTogglePin,
    onToggleArchived,
    onSetOrchestratorLabel,
    onRename,
    onExport,
    onCopySession,
    onShowInTown,
    sectionActions,
    requestProjectAdd,
    removeFromProject,
  };
  const target = useRef(latest);
  target.current = latest;

  const bulk = selection.size > 1;

  const selecting = selection.size > 0;
  useEffect(() => {
    if (!selecting || bulkDeleteTargets) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!(event.target instanceof Element) || !sidebarRoot.current?.contains(event.target)) return;
      // Escape that shuts a menu or dialog is that surface's own; the selection outlives it.
      if (event.target.closest('[role="menu"], [role="dialog"]')) return;
      clearSelection();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selecting, bulkDeleteTargets, clearSelection]);

  /**
   * A moved row keeps its updatedAt slot in the group it lands in, which on a long group is past
   * the cap - the row would leave one group and arrive hidden in the other.
   */
  const moveSession = useCallback((sessionId: string, sectionId: string | null) => {
    setRevealId(sessionId);
    target.current.sectionActions.move(sessionId, sectionId);
  }, []);

  const canCopy = !!onCopySession;
  const canShowInTown = !!onShowInTown;
  const canDeleteMany = !!onDeleteMany;
  const actions = useMemo<RowActions>(() => {
    return {
      select: (sessionId, modifiers) => {
        const primary = !!modifiers && (isMac ? modifiers.metaKey : modifiers.ctrlKey);
        if (modifiers?.shiftKey) {
          const { scrollRoot: root, activeId: open } = target.current;
          // The range may start at the open row, which the window can have left out.
          if (open && !sessionRowElement(root, open)) flushSync(target.current.drawAllRows);
          extendSelection(sessionId, drawnRowIds(root), open, primary);
          return;
        }
        if (primary) {
          toggleSelected(sessionId);
          return;
        }
        // A plain click opens the chat and leaves the selection as it was.
        target.current.onSelect(sessionId);
      },
      toggleSelected,
      bulkArchive: () => target.current.archiveSelected(),
      batchMove: sectionId => target.current.moveSelected(sectionId),
      batchNewSection: () => target.current.requestBatchSection(),
      clearSelection,
      ...(canDeleteMany
        ? {
            bulkDelete: () => target.current.requestDeleteSelected(),
          }
        : {}),
      remove: sessionId => target.current.onDelete(sessionId),
      togglePin: session => target.current.onTogglePin(session),
      toggleArchived: session => target.current.onToggleArchived(session),
      setOrchestratorLabel: (session, label) => target.current.onSetOrchestratorLabel(session, label),
      rename: (session, title) => target.current.onRename(session, title),
      exportAs: (session, format) => target.current.onExport(session, format),
      ...(canCopy ? { copy: (session, kind) => target.current.onCopySession?.(session, kind) } : {}),
      ...(canShowInTown ? { showInTown: place => target.current.onShowInTown?.(place) } : {}),
      message: session => setMessageTarget(session),
      share: session => setShareTarget(session),
      moveToSection: (sessionId, sectionId) => moveSession(sessionId, sectionId),
      requestNewSection: sessionId => setNameRequest({ kind: 'create', sessionId }),
      drag: sessionId => {
        cancelAnimationFrame(dragFrame.current);
        if (!sessionId) {
          setDraggedSession(null);
          setDropTarget(null);
          return;
        }
        // A frame late: Chromium drops a drag whose dragstart reflows the list under it, and
        // starting one is what opens the empty sections' drop slots.
        dragFrame.current = requestAnimationFrame(() => setDraggedSession(sessionId));
      },
      addToProject: (sessionId, project) => target.current.requestProjectAdd(sessionId, project),
      removeFromProject: (sessionId, project) => void target.current.removeFromProject(sessionId, project),
      requestNewProject: sessionId => setProjectNameRequest({ sessionId }),
    };
  }, [moveSession, canCopy, canShowInTown, canDeleteMany, extendSelection, toggleSelected, clearSelection]);

  const selectionProps = (sessionId: string) => {
    const chosen = selection.has(sessionId);
    return {
      selecting,
      checked: chosen,
      bulk: bulk && chosen,
      batchCount: selection.size,
      batchMovable: movableIds.length,
      batchArchivable: archivableIds.length,
      bulkUnarchive: selectionAllArchived && chosen,
    };
  };

  /**
   * Ctrl+1-9 on macOS (Alt+1-9 elsewhere) opens the nth row, counted the way the sidebar draws
   * them and filtered the way the search box currently has them; the primary modifier plus a
   * digit picks a place on the rail (see rail/shortcuts.ts). Bound on the window rather than the
   * sidebar, because a user reaching for it is almost always typing in the composer at the time.
   * Mod+B is the shell's, since it must work in places that have no session list.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const nth = matchSessionShortcut(event);
      if (nth !== null) {
        const session = target.current.ordered[nth - 1];
        if (!session) return;
        event.preventDefault();
        target.current.onSelect(session.id);
        return;
      }

      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;

      // Mod+Shift+F as well as Mod+K: it is where find-across-everything sits in an editor, and
      // Mod+F alone finds in the open conversation. The orchestrator's focus toggle takes the
      // chord first while that view is up (see ViewSwitcher), and marks it handled.
      if (event.shiftKey) {
        if (event.code !== 'KeyF' || event.defaultPrevented) return;
        event.preventDefault();
        if (target.current.collapsed) target.current.onToggleCollapsed();
        setFocusRequest(request => request + 1);
        return;
      }

      // Focus the search, opening the sidebar first if it is collapsed; the effect below focuses
      // once the input exists.
      if (event.key === 'k' || event.key === 'K') {
        event.preventDefault();
        if (target.current.collapsed) target.current.onToggleCollapsed();
        setFocusRequest(request => request + 1);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (focusRequest === 0 || collapsed) return;
    searchInput.current?.focus();
    searchInput.current?.select();
  }, [focusRequest, collapsed]);

  /**
   * A row, then - unless it is folded - every session it spawned beneath it, recursively. One
   * List holds the whole tree so the rails between rows meet. A flat array rather than a
   * Fragment: Joy's List clones each child to mark the first and last, which a Fragment refuses.
   */
  const tree = (
    session: ChatSessionSummary,
    depth: number,
    first: boolean,
    last: boolean,
    guides: string,
    showHost: boolean
  ): ReactNode[] => {
    const children = sections.children.get(session.id) ?? [];
    const under = descendants(session);
    const folded = isFolded(session.id);
    const childGuides = depth > 0 && depth <= MAX_NEST_DEPTH ? guides + (last ? '0' : '1') : guides;
    return [
      <SessionRow
        key={session.id}
        session={session}
        selected={session.id === activeId}
        status={statuses.get(session.id) ?? 'done'}
        pr={prSummaries.get(session.id)}
        review={reviewOf(session)}
        userSections={userSections.sections}
        sectionId={sectionOf(userSections, session.id)}
        actions={actions}
        nestDepth={Math.min(depth, MAX_NEST_DEPTH)}
        nestDeeper={depth > MAX_NEST_DEPTH ? depth : 0}
        nestFirst={first}
        nestLast={last}
        nestGuides={guides}
        subCount={under.length}
        subActivity={loudestActivity(under, statuses)}
        subFolded={folded}
        subFoldable={!searching}
        hintTitle={hints.get(session.id)}
        orchestrator={orchestrators.shown.has(session.id)}
        orchestratorAutomatic={orchestrators.automatic.has(session.id)}
        showHost={showHost}
        projects={projectsOn ? menuProjects : undefined}
        projectId={projectOfSession.get(session.id)?.id}
        exportRequestAt={exportRequestFor(session.id)}
        {...selectionProps(session.id)}
      />,
      ...(folded
        ? []
        : children.flatMap((child, index) =>
            tree(child, depth + 1, index === 0, index === children.length - 1, childGuides, showHost)
          )),
    ];
  };
  const row = (session: ChatSessionSummary) => tree(session, 0, false, false, '', true);
  const groupedRow = (session: ChatSessionSummary) => tree(session, 0, false, false, '', false);
  const refRow = ({ session, match }: (typeof refHits)[number]) => (
    <SessionRow
      key={session.id}
      session={session}
      selected={session.id === activeId}
      status={statuses.get(session.id) ?? 'done'}
      pr={prSummaries.get(session.id)}
      review={reviewOf(session)}
      userSections={userSections.sections}
      sectionId={sectionOf(userSections, session.id)}
      actions={actions}
      subFoldable={false}
      hintTitle={hints.get(session.id)}
      refChip={refLabel(match.ref)}
      orchestrator={orchestrators.shown.has(session.id)}
      orchestratorAutomatic={orchestrators.automatic.has(session.id)}
      showHost
      exportRequestAt={exportRequestFor(session.id)}
      {...selectionProps(session.id)}
    />
  );

  const draggingSectionId = draggedSession ? sectionOf(userSections, draggedSession) : undefined;
  // A selected row carries the whole selection, so targets follow the selection, not the row's own section.
  const batchDrag = !!draggedSession && selection.has(draggedSession) && selection.size > 1;
  const sectionTakesDrag = (sectionId: string) =>
    batchDrag ? movableIds.some(id => sectionOf(userSections, id) !== sectionId) : sectionId !== draggingSectionId;
  const listTakesDrag = batchDrag
    ? movableIds.some(id => sectionOf(userSections, id) !== undefined)
    : !!draggingSectionId;

  // dragover rather than dragenter, which flickers across a section's children. Stopped here so
  // the list around the section never sees it.
  const dragOverSection = (sectionId: string) => (event: DragEvent<HTMLElement>) => {
    if (!draggedSession || !event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = sectionTakesDrag(sectionId) ? 'move' : 'none';
    if (dropTarget?.kind !== 'section' || dropTarget.sectionId !== sectionId) {
      setDropTarget({ kind: 'section', sectionId });
    }
  };

  const dropOnSection = (sectionId: string) => (event: DragEvent<HTMLElement>) => {
    const sessionId = event.dataTransfer.getData(SESSION_DRAG_TYPE);
    if (!sessionId) return;
    event.preventDefault();
    event.stopPropagation();
    actions.drag(null);
    if (selection.has(sessionId) && selection.size > 1) moveSelected(sectionId);
    else if (sectionOf(userSections, sessionId) !== sectionId) moveSession(sessionId, sectionId);
  };

  // Anywhere in the list outside a section takes a session out of its section; a row in no
  // section has nowhere new to go there, so it is not offered as a target at all.
  const dragOverList = (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
    if (!listTakesDrag) {
      // Not prevented, so the list is no target; a section lit up on the way here still goes dark.
      event.dataTransfer.dropEffect = 'none';
      if (dropTarget !== null) setDropTarget(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropTarget?.kind !== 'default') setDropTarget({ kind: 'default' });
  };

  const dropOnList = (event: DragEvent<HTMLElement>) => {
    const sessionId = event.dataTransfer.getData(SESSION_DRAG_TYPE);
    if (!sessionId) return;
    event.preventDefault();
    actions.drag(null);
    if (selection.has(sessionId) && selection.size > 1) moveSelected(null);
    else if (sectionOf(userSections, sessionId) !== undefined) moveSession(sessionId, null);
  };

  // A web chat not already in the project lands in it; anything else is refused, with no highlight.
  const projectTakesDrag = (projectId: string) => {
    if (!draggedSession || batchDrag) return false;
    const dragged = sessions.find(session => session.id === draggedSession);
    return !!dragged && webNotebookIdOf(dragged) !== undefined && projectOfSession.get(dragged.id)?.id !== projectId;
  };
  const dragOverProject = (projectId: string) => (event: DragEvent<HTMLElement>) => {
    if (!draggedSession || !event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
    event.stopPropagation();
    if (dropTarget !== null) setDropTarget(null);
    if (!projectTakesDrag(projectId)) {
      event.dataTransfer.dropEffect = 'none';
      if (projectDrop !== null) setProjectDrop(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (projectDrop !== projectId) setProjectDrop(projectId);
  };
  const dropOnProject = (project: WebProject) => (event: DragEvent<HTMLElement>) => {
    const sessionId = event.dataTransfer.getData(SESSION_DRAG_TYPE);
    if (!sessionId) return;
    event.preventDefault();
    event.stopPropagation();
    const takes = projectTakesDrag(project.id);
    actions.drag(null);
    setProjectDrop(null);
    if (takes) requestProjectAdd(sessionId, project);
  };

  const webProjectGroup = (group: WebProjectGroup) => {
    const open = isProjectOpen(group.project.id);
    return (
      <Box key={group.project.id} data-testid="sidebar-project" data-project-id={group.project.id}>
        <ProjectGroupRow
          project={group.project}
          open={open}
          onToggle={next =>
            setOpenProjects(current => {
              const updated = new Set(current);
              if (next) updated.add(group.project.id);
              else updated.delete(group.project.id);
              return updated;
            })
          }
          onNewChat={() => webProjects?.onNewChat(group.project.id)}
          onOpenOnWeb={() => webProjects?.onOpenOnWeb(group.project.id)}
          dropTarget={projectDrop === group.project.id}
          onDragOver={dragOverProject(group.project.id)}
          onDrop={dropOnProject(group.project)}
          onDragLeave={event => {
            if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
              setProjectDrop(null);
            }
          }}
        />
        {open &&
          (group.sessions.length > 0 ? (
            <Box sx={{ pl: `${NEST_INDENT}px` }}>
              <CappedSessionRows
                groupKey={`web-project:${group.project.id}`}
                testIdPrefix="sidebar-web-project"
                sessions={group.sessions}
                uncapped={searching}
                activeId={activeId}
                statuses={statuses}
                revealId={revealId}
                row={row}
                descendants={descendants}
              />
            </Box>
          ) : (
            <ProjectsNote indent>No chats yet</ProjectsNote>
          ))}
      </Box>
    );
  };

  // Loading and failed draw the label with a note; a ready account with no projects draws nothing.
  const projectsBlock = (() => {
    if (!projectsOn || !webProjects) return null;
    const { state } = webProjects;
    if (state.status === 'ready' && sections.webProjects.length === 0) return null;
    if (state.status !== 'ready' && searching) return null;
    return (
      <Box data-testid="sidebar-projects">
        <ProjectsLabel onNewProject={() => setProjectNameRequest({})} />
        {state.status === 'loading' && <ProjectsNote>Loading projects...</ProjectsNote>}
        {state.status === 'error' && (
          <ProjectsNote>
            Could not load projects.
            <Button
              size="sm"
              variant="plain"
              onClick={webProjects.onRetry}
              sx={{ ml: 0.5, minHeight: 0, py: 0, px: 0.5, fontSize: 'inherit' }}
              data-testid="sidebar-projects-retry-btn"
            >
              Try again
            </Button>
          </ProjectsNote>
        )}
        {sections.webProjects.map(webProjectGroup)}
      </Box>
    );
  })();

  const customGroup = (group: CustomGroup) => (
    <Box
      key={group.section.id}
      onDragOver={dragOverSection(group.section.id)}
      onDrop={dropOnSection(group.section.id)}
      sx={{
        borderRadius: '8px',
        transition: 'background-color 120ms',
        ...(dropTarget?.kind === 'section' &&
          dropTarget.sectionId === group.section.id &&
          group.section.id !== draggingSectionId && { bgcolor: 'primary.softBg' }),
      }}
      data-testid="sidebar-section"
      data-section-id={group.section.id}
      data-drop-target={
        dropTarget?.kind === 'section' && dropTarget.sectionId === group.section.id ? 'true' : undefined
      }
    >
      <CustomSectionHeader
        section={group.section}
        onCreateSession={section => onCreateInSection(section.id)}
        onRename={requestRename}
        onDelete={section => sectionActions.remove(section.id)}
      />
      {group.sessions.length > 0 ? (
        <CappedSessionRows
          groupKey={`section:${group.section.id}`}
          testIdPrefix="sidebar-section"
          sessions={group.sessions}
          uncapped={searching}
          activeId={activeId}
          statuses={statuses}
          revealId={revealId}
          row={row}
          descendants={descendants}
        />
      ) : (
        // Nothing at rest, where a line of text read as a row; a dashed slot only while a row is in the air.
        draggedSession && (
          <Box
            sx={{
              mx: 0.5,
              my: 0.25,
              height: 28,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: '6px',
              border: '1px dashed',
              borderColor:
                dropTarget?.kind === 'section' && dropTarget.sectionId === group.section.id
                  ? 'primary.outlinedBorder'
                  : 'neutral.outlinedBorder',
            }}
            data-testid="sidebar-section-drop-zone"
          >
            <Typography level="body-xs" textColor="text.tertiary">
              Drop here
            </Typography>
          </Box>
        )
      )}
    </Box>
  );

  const submitSectionName = (name: string) => {
    if (!nameRequest) return;
    if (nameRequest.kind === 'create' && nameRequest.sessionIds) {
      const ids = nameRequest.sessionIds;
      void runBatch('move', 'move', ids, () => sectionActions.createWith(name, ids));
    } else if (nameRequest.kind === 'create') sectionActions.create(name, nameRequest.sessionId);
    else sectionActions.rename(nameRequest.sectionId, name);
  };

  // Collapsed, the place rail beside this is all that shows; state above is kept for re-expanding.
  if (collapsed) return null;

  return (
    <Stack
      ref={sidebarRoot}
      sx={{
        width,
        flexShrink: 0,
        position: 'relative',
        borderRight: '1px solid',
        borderColor: 'divider',
        bgcolor: 'background.level1',
        height: '100%',
      }}
      data-testid="sidebar"
    >
      {/* Straddles the border, so the two pixels either side of the edge both work. */}
      <ResizeHandle
        edge="right"
        label="Resize sidebar"
        testId="sidebar-resize-handle"
        width={width}
        min={SIDEBAR_MIN_WIDTH}
        max={SIDEBAR_MAX_WIDTH}
        defaultWidth={SIDEBAR_DEFAULT_WIDTH}
        clamp={clampSidebarWidth}
        dragging={dragging}
        onWidth={setWidth}
        onCommit={writeSidebarWidth}
        onDraggingChange={setDragging}
        sx={{ right: -2 }}
      />
      <Stack direction="row" sx={{ alignItems: 'center', gap: 0.5, px: 1.5, pt: 1.5, pb: 1 }}>
        <Typography level="title-sm" sx={{ flex: 1, pl: 0.5 }} data-testid="sidebar-place-title">
          {mode === 'code' ? 'Code' : 'Chat'}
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

      <Stack spacing={0.25} sx={{ px: 1, pb: 1 }}>
        {/* One label and one behaviour in both modes: it makes a session and opens nothing.
            A Code session starts unbound and its chip row is where a project is chosen. */}
        <NavItem icon={<PlusIcon />} label="New" onClick={onCreate} testId="chat-new-session-btn" />
        {onNewSessionOnHost && onAddProject && (
          <HostNewMenu onNewSessionOnHost={onNewSessionOnHost} onAddProject={onAddProject} />
        )}
        {onOpenMissionControl && (
          <NavItem
            icon={<MissionControlIcon />}
            label="Mission Control"
            onClick={onOpenMissionControl}
            testId="sidebar-mission-control-btn"
          />
        )}
        <Box sx={{ px: 0.5, pt: 0.5 }}>
          <Input
            size="sm"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              const titleHit = ordered[0]?.id;
              const messageHit = messageHits[0]?.sessionId;
              if (event.key === 'Enter' && query.trim() && (titleHit ?? messageHit)) {
                event.preventDefault();
                if (titleHit) onSelect(titleHit);
                else if (messageHit && onOpenMessageResult) onOpenMessageResult(messageHit, query.trim());
                else if (messageHit) onSelect(messageHit);
              } else if (event.key === 'ArrowDown' && query.trim()) {
                const row = scrollRoot?.querySelector<HTMLElement>('[role="button"], button, [tabindex="0"]');
                if (row) {
                  event.preventDefault();
                  row.focus();
                }
              } else if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
            placeholder={mode === 'chat' ? 'Search chats and messages' : 'Search, or an issue / PR number'}
            startDecorator={<SearchIcon />}
            slotProps={{ input: { ref: searchInput, 'data-testid': 'chat-search-input' } }}
          />
          {localHistory.error && (
            <Alert
              size="sm"
              color="danger"
              variant="soft"
              sx={{ mt: 0.5 }}
              endDecorator={
                <Button
                  size="sm"
                  variant="plain"
                  color="danger"
                  onClick={localHistory.retry}
                  data-testid="local-history-retry-btn"
                >
                  Try again
                </Button>
              }
              data-testid="local-history-error"
            >
              <Tooltip title={localHistory.error.reason} size="sm">
                <span tabIndex={0} aria-description={localHistory.error.reason}>
                  Couldn&apos;t search messages.
                </span>
              </Tooltip>
            </Alert>
          )}
        </Box>
        {renameError && (
          <Alert
            size="sm"
            color="danger"
            variant="soft"
            sx={{ cursor: 'pointer', mx: 0.5 }}
            onClick={onDismissRenameError}
            data-testid="chat-rename-error"
          >
            {renameError}
          </Alert>
        )}
        {batchError && (
          <Alert
            size="sm"
            color="danger"
            variant="soft"
            sx={{ cursor: 'pointer', mx: 0.5 }}
            onClick={() => setBatchError(null)}
            data-testid="sidebar-selection-error"
          >
            {batchError}
          </Alert>
        )}
        {sectionError && (
          <Alert
            size="sm"
            color="danger"
            variant="soft"
            sx={{ cursor: 'pointer', mx: 0.5 }}
            onClick={onDismissSectionError}
            data-testid="chat-section-error"
          >
            {sectionError}
          </Alert>
        )}
        {projectError && (
          <Alert
            size="sm"
            color="danger"
            variant="soft"
            sx={{ cursor: 'pointer', mx: 0.5 }}
            onClick={() => setProjectError(null)}
            data-testid="chat-project-error"
          >
            {projectError}
          </Alert>
        )}
      </Stack>

      <Box
        sx={{
          overflowY: 'auto',
          flex: 1,
          px: 1,
          pb: 1,
          ...thinScrollbarSx,
          // Inset so the outline never adds to the width or is clipped by the scroll edge.
          ...(dropTarget?.kind === 'default' && {
            boxShadow: 'inset 0 0 0 2px var(--joy-palette-primary-outlinedBorder)',
          }),
        }}
        onContextMenu={event => {
          const clicked = event.target instanceof Element ? event.target : null;
          if (clicked?.closest(OWN_CONTEXT_TARGETS)) return;
          event.preventDefault();
          const sectionId = clicked?.closest('[data-section-id]')?.getAttribute('data-section-id');
          const section = userSections.sections.find(entry => entry.id === sectionId);
          setContextMenu({ x: event.clientX, y: event.clientY, section });
        }}
        onDragOver={dragOverList}
        onDrop={dropOnList}
        onDragLeave={event => {
          // Only when the pointer leaves the list itself, not when it crosses into a child.
          if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
            setDropTarget(null);
          }
        }}
        data-drop-target={dropTarget?.kind === 'default' ? 'true' : undefined}
        onKeyDown={event => {
          if (event.key.toLowerCase() !== 'a' || !(isMac ? event.metaKey : event.ctrlKey)) return;
          if (event.shiftKey || event.altKey) return;
          const from = event.target;
          if (!(from instanceof Element) || from.closest('input, textarea, [role="menu"], [role="dialog"]')) return;
          event.preventDefault();
          selectAllRows();
        }}
        data-testid="sidebar-session-scroll"
        ref={setScrollRoot}
      >
        {loading ? (
          <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1 }}>
            Loading conversations...
          </Typography>
        ) : empty && searching ? (
          messageResults(false)
        ) : empty ? (
          !syncHints ? (
            emptyLine
          ) : (
            syncHints(true, emptyLine)
          )
        ) : (
          <>
            {!searching && syncHints?.(false, null)}
            {refHits.length > 0 && (
              <Box data-testid="sidebar-ref-matches">
                <SectionLabel>Issues and pull requests</SectionLabel>
                <List size="sm" sx={SESSION_LIST_SX}>
                  {refHits.map(refRow)}
                </List>
              </Box>
            )}

            {sections.pinned.length > 0 && (
              <Box data-testid="sidebar-pinned">
                <SectionLabel>Pinned</SectionLabel>
                <List size="sm" sx={SESSION_LIST_SX}>
                  {sections.pinned.flatMap(row)}
                </List>
              </Box>
            )}

            {projectsBlock}

            {sections.custom.map(customGroup)}

            {sections.projects.map(group => {
              const rows = (
                <>
                  <ProjectHeader
                    group={group}
                    onCreateInProject={target => onCreateInProject(target.hostId, target.directory)}
                  />
                  {group.hostId !== LOCAL_HOST_ID && <HostStaleNote hostId={group.hostId} />}
                  <CappedSessionRows
                    groupKey={`project:${group.key}`}
                    testIdPrefix="sidebar-project"
                    sessions={group.sessions}
                    uncapped={searching}
                    activeId={activeId}
                    statuses={statuses}
                    revealId={revealId}
                    row={groupedRow}
                    descendants={descendants}
                  />
                </>
              );
              return (
                <Box key={group.key} data-testid="project-group">
                  {group.hostId === LOCAL_HOST_ID ? (
                    rows
                  ) : (
                    <HostProjectFrame hostId={group.hostId}>{rows}</HostProjectFrame>
                  )}
                </Box>
              );
            })}

            {placeholderHosts.map(hostId => (
              <HostListPlaceholder key={hostId} hostId={hostId} />
            ))}

            {sections.dated ? (
              <DateGroupLists
                groups={unfiled.groups}
                divided={sections.pinned.length > 0 || projectsBlock !== null || sections.custom.length > 0}
                row={row}
              />
            ) : (
              sections.loose.length > 0 && (
                <Box>
                  {/* In Code mode these are the sessions with no project yet, and they sit under
                    the project groups - unlabelled they read as belonging to the last one. */}
                  {(refHits.length > 0 ||
                    sections.pinned.length > 0 ||
                    sections.custom.length > 0 ||
                    sections.projects.length > 0) && <SectionLabel>No project</SectionLabel>}
                  <List size="sm" sx={SESSION_LIST_SX}>
                    {unfiled.groups.flatMap(group => group.sessions).flatMap(row)}
                  </List>
                </Box>
              )
            )}

            {unfiled.hidden > 0 && (
              <RowWindowSpacer
                drawn={unfiled.drawn}
                hidden={unfiled.hidden}
                root={scrollRoot}
                onGrow={rowWindow.growTo}
              />
            )}

            {/* Shut by default so a first sync of hundreds of transcripts does not bury the
                user's own work; a search opens it, since a match hidden behind it is no match. */}
            {sections.imported.length > 0 && (
              <Box data-testid="sidebar-imported">
                <Button
                  fullWidth
                  size="sm"
                  variant="plain"
                  color="neutral"
                  onClick={() => setImportedOpen(open => !open)}
                  endDecorator={<ChevronIcon open={importedShown} />}
                  sx={{ justifyContent: 'flex-start', mt: 1, fontWeight: 'md' }}
                  data-testid="sidebar-imported-toggle-btn"
                >
                  <Box sx={{ flex: 1, textAlign: 'left' }}>Imported from Claude ({sections.imported.length})</Box>
                </Button>
                {importedShown && (
                  <List size="sm" sx={SESSION_LIST_SX}>
                    {sections.imported.flatMap(row)}
                  </List>
                )}
              </Box>
            )}

            {/* Shut by default, and counted on the header: an archived conversation is still
                there to get back, which is the whole difference from deleting one. */}
            {sections.archived.length > 0 && (
              <Box data-testid="sidebar-archived">
                <Button
                  fullWidth
                  size="sm"
                  variant="plain"
                  color="neutral"
                  onClick={() => setArchivedOpen(open => !open)}
                  endDecorator={<ChevronIcon open={archivedOpen} />}
                  sx={{ justifyContent: 'flex-start', mt: 1, fontWeight: 'md' }}
                  data-testid="sidebar-archived-btn"
                >
                  <Box sx={{ flex: 1, textAlign: 'left' }}>Archived ({sections.archived.length})</Box>
                </Button>
                {archivedOpen && (
                  <List size="sm" sx={SESSION_LIST_SX}>
                    {sections.archived.flatMap(row)}
                  </List>
                )}
              </Box>
            )}
            {searching && messageResults(true)}
          </>
        )}
        {/* Outside the empty check: a mode with no row in the loaded pages may still have older ones. */}
        {!loading && !searching && paging && <SessionListFooter paging={paging} scrollRoot={scrollRoot} />}
        {searching && remoteMatches.total > remoteMatches.sessions.length && (
          <Typography
            level="body-xs"
            textColor="text.tertiary"
            sx={{ px: 1, py: 0.75 }}
            data-testid="sidebar-search-capped"
          >
            Showing the newest {remoteMatches.sessions.length} of {remoteMatches.total} matches. Type more to narrow the
            search.
          </Typography>
        )}
      </Box>

      {selecting && (
        <SelectionBar
          count={selection.size}
          allSelected={allDrawnSelected}
          allArchived={selectionAllArchived}
          movable={movableIds.length}
          busy={batchBusy}
          userSections={userSections.sections}
          onSelectAll={selectAllRows}
          onClear={clearSelection}
          onArchive={archiveSelected}
          onMove={moveSelected}
          onNewSection={requestBatchSection}
          onDelete={onDeleteMany ? requestDeleteSelected : undefined}
        />
      )}

      {/* Anchored to a zero-size point at the cursor, since a Joy Menu has to hang off a button. */}
      <Dropdown open={contextMenu !== null} onOpenChange={(_event, open) => !open && setContextMenu(null)}>
        <MenuButton
          slots={{ root: 'span' }}
          slotProps={{
            root: {
              'aria-hidden': true,
              tabIndex: -1,
              style: {
                position: 'fixed',
                left: contextMenu?.x ?? 0,
                top: contextMenu?.y ?? 0,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              },
            },
          }}
        />
        <Menu size="sm" placement="bottom-start" data-testid="sidebar-context-menu">
          {contextMenu?.section && (
            <MenuItem
              onClick={() => contextMenu.section && onCreateInSection(contextMenu.section.id)}
              data-testid="sidebar-context-new-in-section-btn"
            >
              New session in {contextMenu.section.name}
            </MenuItem>
          )}
          {contextMenu?.section && (
            <MenuItem
              onClick={() => contextMenu.section && requestRename(contextMenu.section)}
              data-testid="sidebar-context-rename-section-btn"
            >
              Rename section
            </MenuItem>
          )}
          <MenuItem onClick={onCreate} data-testid="sidebar-context-new-session-btn">
            New session
          </MenuItem>
          <MenuItem onClick={() => setNameRequest({ kind: 'create' })} data-testid="sidebar-context-new-section-btn">
            New section
          </MenuItem>
          {projectsOn && (
            <MenuItem onClick={() => setProjectNameRequest({})} data-testid="sidebar-context-new-project-btn">
              New project...
            </MenuItem>
          )}
        </Menu>
      </Dropdown>

      {nameRequest && (
        <SectionNameDialog request={nameRequest} onSubmit={submitSectionName} onClose={() => setNameRequest(null)} />
      )}

      {projectNameRequest && (
        <ProjectNameDialog
          forChat={!!projectNameRequest.sessionId}
          onSubmit={submitProjectName}
          onClose={() => setProjectNameRequest(null)}
        />
      )}

      {shareRequest && (
        <ShareConfirmDialog
          project={shareRequest.project}
          onConfirm={async dontAskAgain => {
            await runProjectAdd(shareRequest.sessionId, shareRequest.project, dontAskAgain);
            setShareRequest(null);
          }}
          onCancel={() => {
            const { sessionId } = shareRequest;
            setShareRequest(null);
            requestAnimationFrame(() => focusRowMenuButton(scrollRoot, sessionId));
          }}
        />
      )}

      {messageTarget && <MessageSessionDialog session={messageTarget} onClose={() => setMessageTarget(null)} />}
      {shareTarget && (
        <ShareChatDialog
          key={shareTarget.id}
          session={shareTarget}
          onClose={() => setShareTarget(null)}
          // Hands over to the row's own Export view, which focuses its first format.
          onExport={() => setExportRequest({ sessionId: shareTarget.id, at: Date.now() })}
          onTurnOnWebSync={mode === 'chat' ? onTurnOnWebSync : undefined}
        />
      )}

      {bulkDeleteTargets && (
        <BulkDeleteDialog
          sessions={bulkDeleteTargets}
          hiddenCount={bulkDeleteHidden}
          defaultRemoveWorktree={!bulkDeleteKeepWorktree}
          onConfirm={requests => {
            deleteConfirmed(bulkDeleteTargets, requests);
            setBulkDeleteTargets(null);
          }}
          onClose={() => setBulkDeleteTargets(null)}
        />
      )}
    </Stack>
  );
}
