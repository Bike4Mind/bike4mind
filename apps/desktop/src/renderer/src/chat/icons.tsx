import type { ReactNode } from 'react';
import { markShapes, symbolCutoutPath } from './bob/bobMarkGeometry';

/**
 * The handful of 16px glyphs the sidebar needs.
 *
 * Inline rather than from an icon package: the desktop app ships no icon dependency today, and
 * adding one to draw seven shapes would pull a few thousand more into the bundle. They inherit
 * `currentColor`, so a Joy button's own colour and variant still decide how they look.
 */
function Glyph({
  children,
  size = 16,
  strokeWidth = 1.5,
}: {
  children: ReactNode;
  size?: number;
  strokeWidth?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function PlusIcon() {
  return (
    <Glyph>
      <path d="M8 3.5v9M3.5 8h9" />
    </Glyph>
  );
}

export function MinusIcon() {
  return (
    <Glyph>
      <path d="M3.5 8h9" />
    </Glyph>
  );
}

export function SearchIcon() {
  return (
    <Glyph>
      <circle cx="7" cy="7" r="3.75" />
      <path d="M9.8 9.8l2.7 2.7" />
    </Glyph>
  );
}

export function GearIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="2.6" />
      <path d="M8 2.2v1.3M8 12.5v1.3M13.8 8h-1.3M3.5 8H2.2M12.1 3.9l-.9.9M4.8 11.2l-.9.9M12.1 12.1l-.9-.9M4.8 4.8l-.9-.9" />
    </Glyph>
  );
}

export function ChevronIcon({ open }: { open: boolean }) {
  return (
    <Glyph>
      <path d={open ? 'M4 10l4-4 4 4' : 'M6 4l4 4-4 4'} />
    </Glyph>
  );
}

/** A row that opens somewhere else, as the account menu's version row does. */
export function ChevronRightIcon() {
  return (
    <Glyph>
      <path d="M6 4l4 4-4 4" />
    </Glyph>
  );
}

/** A find step: up to the previous match, or down to the next. */
export function FindStepIcon({ direction }: { direction: 'up' | 'down' }) {
  return (
    <Glyph>
      <path d={direction === 'up' ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} />
    </Glyph>
  );
}

/** A pager step: back to the previous item, or on to the next. */
export function PagerIcon({ direction }: { direction: 'previous' | 'next' }) {
  return (
    <Glyph>
      <path d={direction === 'previous' ? 'M10 4L6 8l4 4' : 'M6 4l4 4-4 4'} />
    </Glyph>
  );
}

/** Following whatever needs attention: a ring around a dot. */
export function FollowIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="5" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    </Glyph>
  );
}

/** Sessions branching off another one: a stem turning into an arrow. */
export function SubSessionsIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <path d="M4.5 2.5v5.25A2.75 2.75 0 0 0 7.25 10.5h5.25M10 8l2.5 2.5L10 13" />
    </Glyph>
  );
}

/** Disclosure for a row that expands downward in place: points down closed, up open. */
export function DisclosureIcon({ open }: { open: boolean }) {
  return (
    <Glyph>
      <path d={open ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} />
    </Glyph>
  );
}

/** The caret on a split button, which points at the menu it opens rather than at its own state. */
export function CaretDownIcon() {
  return (
    <Glyph>
      <path d="M4 6l4 4 4-4" />
    </Glyph>
  );
}

export function CloseIcon() {
  return (
    <Glyph>
      <path d="M4 4l8 8M12 4l-8 8" />
    </Glyph>
  );
}

/** The sidebar collapse toggle: a panel with its left column marked off. */
export function PanelLeftIcon() {
  return (
    <Glyph>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M6.5 3v10" />
    </Glyph>
  );
}

export function FolderIcon() {
  return (
    <Glyph>
      <path d="M2 4.5A1.5 1.5 0 013.5 3h2.4l1.3 1.6h5.3A1.5 1.5 0 0114 6.1v5.4A1.5 1.5 0 0112.5 13h-9A1.5 1.5 0 012 11.5z" />
    </Glyph>
  );
}

/** A commit on a branch line: the git-branch glyph, for the branch chip. */
export function BranchIcon() {
  return (
    <Glyph>
      <circle cx="4.5" cy="4" r="1.6" />
      <circle cx="4.5" cy="12" r="1.6" />
      <circle cx="11.5" cy="4" r="1.6" />
      <path d="M4.5 5.6v4.8M9.9 4h-.4a5 5 0 00-5 5v1.4" />
    </Glyph>
  );
}

/** Add one more folder to the session's context. */
export function FolderPlusIcon() {
  return (
    <Glyph>
      <path d="M2 4.5A1.5 1.5 0 013.5 3h2.4l1.3 1.6h5.3A1.5 1.5 0 0114 6.1v5.4A1.5 1.5 0 0112.5 13h-9A1.5 1.5 0 012 11.5z" />
      <path d="M8 6.8v3.4M6.3 8.5h3.4" />
    </Glyph>
  );
}

export function PaperclipIcon() {
  return (
    <Glyph>
      <path d="M13 7.6l-5 5a3.2 3.2 0 01-4.5-4.5l5.4-5.4a2.1 2.1 0 013 3l-5.3 5.3a1 1 0 01-1.5-1.5l4.8-4.8" />
    </Glyph>
  );
}

/** Which b4m backend answers. A server, not a laptop: this app's agent always runs here. */
export function CpuIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <rect x="4" y="4" width="8" height="8" rx="1.2" />
      <rect x="6.5" y="6.5" width="3" height="3" rx="0.5" />
      <path d="M6 1.5v2.5M10 1.5v2.5M6 12v2.5M10 12v2.5M1.5 6h2.5M1.5 10h2.5M12 6h2.5M12 10h2.5" />
    </Glyph>
  );
}

export function ServerIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <rect x="2.5" y="3" width="11" height="4" rx="1.2" />
      <rect x="2.5" y="9" width="11" height="4" rx="1.2" />
      <path d="M5 5h.01M5 11h.01" />
    </Glyph>
  );
}

export function MoreIcon() {
  return (
    <Glyph>
      <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
    </Glyph>
  );
}

export function ArtifactIcon() {
  return (
    <Glyph>
      <rect x="2.5" y="2.75" width="11" height="10.5" rx="1.5" />
      <path d="M2.5 6.25h11" />
      <path d="M5.25 9.25h5.5M5.25 11.25h3.5" />
    </Glyph>
  );
}

/** Mission Control: every orchestration at a glance, as a dashboard of uneven tiles (lucide layout-dashboard). */
export function MissionControlIcon() {
  return (
    <Glyph>
      <rect x="2.25" y="2.25" width="5" height="6" rx="1" />
      <rect x="8.75" y="2.25" width="5" height="3.5" rx="1" />
      <rect x="8.75" y="7.25" width="5" height="6.5" rx="1" />
      <rect x="2.25" y="10" width="5" height="3.75" rx="1" />
    </Glyph>
  );
}

/** The three approval modes, in the order the popover offers them, and the selected marker. */
export function HandIcon() {
  return (
    <Glyph>
      <path d="M5 8.5V4.25a1 1 0 0 1 2 0V8m0-.5V3.25a1 1 0 0 1 2 0V8m0-.75V4.25a1 1 0 0 1 2 0V8.5" />
      <path d="M13 6.75a1 1 0 0 1 2 0V10a4.5 4.5 0 0 1-4.5 4.5H9.2a4 4 0 0 1-3.1-1.47L3.6 9.95a1 1 0 0 1 1.5-1.3L7 10.5" />
    </Glyph>
  );
}

export function ShieldIcon() {
  return (
    <Glyph>
      <path d="M8 1.75 13.25 3.5v4.25c0 3-2.15 5.65-5.25 6.5-3.1-.85-5.25-3.5-5.25-6.5V3.5Z" />
      <path d="m5.9 7.9 1.5 1.5 2.9-2.9" />
    </Glyph>
  );
}

export function WarningIcon() {
  return (
    <Glyph>
      <path d="M7.14 2.4a1 1 0 0 1 1.72 0l5.4 9.35a1 1 0 0 1-.86 1.5H2.6a1 1 0 0 1-.86-1.5Z" />
      <path d="M8 6v3.25" />
      <circle cx="8" cy="11.25" r="0.75" fill="currentColor" stroke="none" />
    </Glyph>
  );
}

/** Time running out: credits that expire unless spent first. */
export function HourglassIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <path d="M4 1.75h8M4 14.25h8" />
      <path d="M5 1.75v2.1c0 1.1.6 2 1.6 2.6L8 7.4l1.4-.95c1-.6 1.6-1.5 1.6-2.6v-2.1" />
      <path d="M5 14.25v-2.1c0-1.1.6-2 1.6-2.6L8 8.6l1.4.95c1 .6 1.6 1.5 1.6 2.6v2.1" />
    </Glyph>
  );
}

export function ClockIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.75V8l2.25 1.5" />
    </Glyph>
  );
}

export function TemporaryChatIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <circle cx="8" cy="8" r="6.25" strokeDasharray="2.4 1.9" />
      <path d="M8 4.75V8l2.25 1.5" />
    </Glyph>
  );
}

export function CheckIcon() {
  return (
    <Glyph>
      <path d="m3.5 8.5 3 3 6-7" />
    </Glyph>
  );
}

/** Copy to the clipboard: a sheet laid over the one it was copied from. */
export function CopyIcon() {
  return (
    <Glyph>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
    </Glyph>
  );
}

/** Appearance: one disc with half of it filled - the same glyph whichever scheme is in force. */
export function ContrastIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none" />
    </Glyph>
  );
}

/** Text size: a small T beside a large one. */
export function TextSizeIcon() {
  return (
    <Glyph>
      <path d="M1.5 7h5M4 7v6M7.5 3h7M11 3v10" />
    </Glyph>
  );
}

/** The background-task panel's collapse toggle: a panel with its right column marked off. */
/** Share a chat: the macOS share shape, a box with an arrow leaving it upward. */
export function ShareIcon() {
  return (
    <Glyph>
      <path d="M8 9.5V2.25M5.25 5 8 2.25 10.75 5" />
      <path d="M5.5 7H4.25a.75.75 0 0 0-.75.75v5.5c0 .41.34.75.75.75h7.5c.41 0 .75-.34.75-.75v-5.5a.75.75 0 0 0-.75-.75H10.5" />
    </Glyph>
  );
}

export function PanelRightIcon() {
  return (
    <Glyph>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M9.5 3v10" />
    </Glyph>
  );
}

/** Agent View's composer toggle: a panel with its bottom row marked off, filled while that row is shown. */
export function PanelBottomIcon({ shown }: { shown: boolean }) {
  return (
    <Glyph>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M2 9.5h12" />
      {shown && (
        <path d="M2.5 9.5h11v1.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z" fill="currentColor" stroke="none" />
      )}
    </Glyph>
  );
}

/** The Tavern view: a tankard. */
export function TavernIcon() {
  return (
    <Glyph>
      <path d="M3.5 4.5h7v8a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1z" />
      <path d="M10.5 6.5h1.5a1.5 1.5 0 0 1 0 3h-1.5" />
      <path d="M3.5 4.5c0-1.5 1.2-2 2-1.5.6-1 2.4-1 3 0 .8-.5 2 0 2 1.5" />
    </Glyph>
  );
}

/** The orchestrating conversation itself, beside the agents it runs. */
export function ConversationIcon() {
  return (
    <Glyph>
      <path d="M13.5 7.5c0 2.5-2.5 4.5-5.5 4.5a6.5 6.5 0 0 1-2-.3L3 13l.8-2.5a4.2 4.2 0 0 1-1.3-3C2.5 5 5 3 8 3s5.5 2 5.5 4.5z" />
    </Glyph>
  );
}

/** Agents run from one conversation: a hub and the three it hands work to. */
export function AgentsIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8.5" r="1.75" />
      <circle cx="3.25" cy="3.75" r="1.25" />
      <circle cx="12.75" cy="3.75" r="1.25" />
      <circle cx="8" cy="13.75" r="1.25" />
      <path d="M4.2 4.7l2.5 2.5M11.8 4.7l-2.5 2.5M8 10.25v2.25" />
    </Glyph>
  );
}

/** The Board view: three columns. */
export function BoardIcon() {
  return (
    <Glyph>
      <rect x="2" y="3" width="3" height="10" rx="1" />
      <rect x="6.5" y="3" width="3" height="7" rx="1" />
      <rect x="11" y="3" width="3" height="4.5" rx="1" />
    </Glyph>
  );
}

/** The Table view: a header and rows. */
export function TableIcon() {
  return (
    <Glyph>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M2 6.5h12M2 9.75h12M6 6.5v6.5" />
    </Glyph>
  );
}

/** The Plan view: a checked item and two pending ones. */
export function PlanIcon() {
  return (
    <Glyph>
      <path d="M2.5 4.25l1 1 1.75-2M2.5 9l1 1 1.75-2M7.5 4h6M7.5 8.75h6M2.5 13h2.75M7.5 13h6" />
    </Glyph>
  );
}

/** The Tile Wall view: an even grid of tiles. */
export function TileWallIcon() {
  return (
    <Glyph>
      <rect x="2" y="2.5" width="5" height="5" rx="1" />
      <rect x="9" y="2.5" width="5" height="5" rx="1" />
      <rect x="2" y="8.5" width="5" height="5" rx="1" />
      <rect x="9" y="8.5" width="5" height="5" rx="1" />
    </Glyph>
  );
}

/** The Aquarium view: a fish. */
export function AquariumIcon() {
  return (
    <Glyph>
      <path d="M2.5 8c2-3 6-3.5 8.5 0-2.5 3.5-6.5 3-8.5 0z" />
      <path d="M11 8l2.5-2v4z" />
    </Glyph>
  );
}

/** The Swimlanes view: stacked, indented lanes. */
export function SwimlanesIcon() {
  return (
    <Glyph>
      <path d="M2 3.5h12M4.5 8h9.5M7 12.5h7" />
    </Glyph>
  );
}

/** The Constellation view: a hub linked to satellites. */
export function ConstellationIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="1.75" />
      <circle cx="3" cy="3.5" r="1" />
      <circle cx="13" cy="4.5" r="1" />
      <circle cx="11.5" cy="13" r="1" />
      <path d="M6.7 6.7 3.7 4.2M9.7 7 12.3 5M9.2 9.5l1.6 2.7" />
    </Glyph>
  );
}

/** The Transit view: a line with stops. */
export function TransitIcon() {
  return (
    <Glyph>
      <path d="M1.5 8h13" />
      <circle cx="3.5" cy="8" r="1.5" />
      <circle cx="8" cy="8" r="1.5" />
      <circle cx="12.5" cy="8" r="1.5" />
    </Glyph>
  );
}

/**
 * The header's way to the agents stage: a grid of agent cards. Kept apart from AgentsIcon, which is
 * the composer's Orchestrate behaviour, so the view switch never reads as a second copy of it.
 */
export function AgentStageIcon() {
  return (
    <Glyph>
      <rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1" />
      <rect x="9" y="2.25" width="4.75" height="4.75" rx="1" />
      <rect x="2.25" y="9" width="4.75" height="4.75" rx="1" />
      <rect x="9" y="9" width="4.75" height="4.75" rx="1" />
    </Glyph>
  );
}

/** Widen the task panel, or put it back: arrows out when narrow, in when already wide. */
export function ExpandIcon({ expanded }: { expanded: boolean }) {
  return (
    <Glyph>
      {expanded ? (
        <path d="M6.5 2.5V6.5H2.5M6.5 6.5 2.5 2.5M9.5 13.5V9.5h4M9.5 9.5l4 4" />
      ) : (
        <path d="M2.5 6.5v-4h4M2.5 2.5l4 4M13.5 9.5v4h-4M13.5 13.5l-4-4" />
      )}
    </Glyph>
  );
}

/** Stop one running task. A filled square, the universal stop mark, not an X. */
export function StopIcon() {
  return (
    <Glyph>
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.2" fill="currentColor" stroke="none" />
    </Glyph>
  );
}

export function PlayIcon() {
  return (
    <Glyph>
      <path d="M5 3.25v9.5L12.5 8z" fill="currentColor" />
    </Glyph>
  );
}

export function PauseIcon() {
  return (
    <Glyph>
      <rect x="4" y="3.5" width="2.75" height="9" rx="0.6" fill="currentColor" stroke="none" />
      <rect x="9.25" y="3.5" width="2.75" height="9" rx="0.6" fill="currentColor" stroke="none" />
    </Glyph>
  );
}

/** A spoken line: a speaker with one sound wave. */
export function SpeakerIcon() {
  return (
    <Glyph>
      <path d="M3 6.25h2.25L8.5 3.5v9L5.25 9.75H3z" />
      <path d="M10.75 5.75a3.25 3.25 0 0 1 0 4.5" />
    </Glyph>
  );
}

/** Clear the finished list. Only ever offered beside tasks that have already ended. */
export function TrashIcon() {
  return (
    <Glyph>
      <path d="M2.75 4.5h10.5M6.5 4.5V3.25a.75.75 0 0 1 .75-.75h1.5a.75.75 0 0 1 .75.75V4.5" />
      <path d="M4 4.5v8a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-8" />
      <path d="M6.75 7v4M9.25 7v4" />
    </Glyph>
  );
}

export function StarIcon({ filled = false }: { filled?: boolean } = {}) {
  return (
    <Glyph>
      <path
        d="M8 2.25l1.75 3.6 3.95.55-2.85 2.8.7 3.9L8 11.25 4.45 13.1l.7-3.9L2.3 6.4l3.95-.55z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </Glyph>
  );
}

export function ArchiveIcon() {
  return (
    <Glyph>
      <rect x="2" y="3" width="12" height="3" rx="0.75" />
      <path d="M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 8.5h3" />
    </Glyph>
  );
}

/** Suggested next prompt: a four-point spark, with a smaller one beside it. */
export function SparkIcon() {
  return (
    <Glyph>
      <path d="M6.5 2.5l1.1 2.9 2.9 1.1-2.9 1.1-1.1 2.9-1.1-2.9L2.5 6.5l2.9-1.1z" />
      <path d="M11.5 9.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" />
    </Glyph>
  );
}

/**
 * What answers the composer: the same upward arrow whether the click sends this turn or queues
 * it behind a running one. One glyph because it is one direction of travel - what differs is
 * only whether a reply is already running, which the label and the tooltip say.
 */
export function ArrowUpIcon() {
  return (
    <Glyph>
      <path d="M8 12.75V3.75M3.9 7.85 8 3.75l4.1 4.1" />
    </Glyph>
  );
}

/** Updates: an arrow into a tray, which is the shape every installer has used for decades. */
export function DownloadIcon() {
  return (
    <Glyph>
      <path d="M8 2.75v7.5M4.4 6.65 8 10.25l3.6-3.6" />
      <path d="M2.75 11.5v1.25a.5.5 0 0 0 .5.5h9.5a.5.5 0 0 0 .5-.5V11.5" />
    </Glyph>
  );
}

/** The agent's browser: a globe, the one shape every browser has used for "the web". */
export function GlobeIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11" />
      <path d="M8 2.5c1.7 1.6 2.6 3.5 2.6 5.5S9.7 12.4 8 13.5C6.3 11.9 5.4 10 5.4 8S6.3 3.6 8 2.5z" />
    </Glyph>
  );
}

export function PhoneIcon() {
  return (
    <Glyph>
      <rect x="4.5" y="1.75" width="7" height="12.5" rx="1.75" />
      <path d="M7 12h2" />
    </Glyph>
  );
}

/** An isometric cube, for the 3D model pane. */
export function CubeIcon() {
  return (
    <Glyph>
      <path d="M8 1.75 13.75 5v6L8 14.25 2.25 11V5z" />
      <path d="M2.25 5 8 8.25 13.75 5M8 8.25v6" />
    </Glyph>
  );
}

export function TerminalIcon() {
  return (
    <Glyph>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M4.75 6.25 6.75 8l-2 1.75M8.25 10h3" />
    </Glyph>
  );
}

/** The header's Panes menu: four tiles, one per pane it can open beside the conversation. */
export function PanesIcon() {
  return (
    <Glyph>
      <rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.1" />
      <rect x="9" y="2.25" width="4.75" height="4.75" rx="1.1" />
      <rect x="2.25" y="9" width="4.75" height="4.75" rx="1.1" />
      <rect x="9" y="9" width="4.75" height="4.75" rx="1.1" />
    </Glyph>
  );
}

/** The browser pane's url bar: back, forward, and a reload that is the same arc both ways. */
export function ArrowLeftIcon() {
  return (
    <Glyph>
      <path d="M12.75 8h-9M7.85 12.1 3.75 8l4.1-4.1" />
    </Glyph>
  );
}

export function ArrowRightIcon() {
  return (
    <Glyph>
      <path d="M3.25 8h9M8.15 3.9 12.25 8l-4.1 4.1" />
    </Glyph>
  );
}

export function ReloadIcon() {
  return (
    <Glyph>
      <path d="M13.25 8a5.25 5.25 0 1 1-1.9-4.05" />
      <path d="M13.4 2.4v3.1h-3.1" />
    </Glyph>
  );
}

export function LoopIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <path d="M2.5 7V5.5a2 2 0 0 1 2-2h8m-2.5-2.25 2.5 2.25L10 5.75M13.5 9v1.5a2 2 0 0 1-2 2h-8M6 10.25l-2.5 2.25L6 14.75" />
    </Glyph>
  );
}

/** The account itself, for the menu row that opens the profile. */
export function UserIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="5.75" r="2.75" />
      <path d="M2.9 13.25a5.1 5.1 0 0 1 10.2 0" />
    </Glyph>
  );
}

export function BillingIcon() {
  return (
    <Glyph>
      <rect x="1.75" y="3" width="12.5" height="10" rx="1.75" />
      <path d="M2 6.25h12M4 10h3" />
    </Glyph>
  );
}

/** Leaving: a door with an arrow walking out of it. */
export function SignOutIcon() {
  return (
    <Glyph>
      <path d="M9.75 2.75h-5a1 1 0 0 0-1 1v8.5a1 1 0 0 0 1 1h5" />
      <path d="M13.25 8h-6.5M10.6 5.35 13.25 8l-2.65 2.65" />
    </Glyph>
  );
}

/**
 * Customize: three sliders, each set somewhere different.
 *
 * The gear went to Settings, which is the name every app draws a gear beside - including the
 * account menu row that now points at it. Two rows in one sidebar cannot both be the gear.
 */
export function SlidersIcon() {
  return (
    <Glyph>
      <path d="M2.75 4.5h10.5M2.75 8h10.5M2.75 11.5h10.5" />
      <circle cx="5.75" cy="4.5" r="1.4" />
      <circle cx="10.25" cy="8" r="1.4" />
      <circle cx="6.75" cy="11.5" r="1.4" />
    </Glyph>
  );
}

/** Reply stats: a bar chart, for the rail of figures beside each reply. */
export function StatsIcon() {
  return (
    <Glyph>
      <path d="M2.5 13.5h11M4.75 11V8.5M8 11V4M11.25 11V6.5" />
    </Glyph>
  );
}

/** Models: a chip, for the models that run on this computer. */
export function ModelsIcon() {
  return (
    <Glyph>
      <rect x="4" y="4" width="8" height="8" rx="1.2" />
      <path d="M6.5 2v2M9.5 2v2M6.5 12v2M9.5 12v2M2 6.5h2M2 9.5h2M12 6.5h2M12 9.5h2" />
    </Glyph>
  );
}

/** A conversation's pull request, on the bar above the composer. */
export function PullRequestIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <circle cx="4.5" cy="3.8" r="1.6" />
      <circle cx="4.5" cy="12.2" r="1.6" />
      <circle cx="11.5" cy="12.2" r="1.6" />
      <path d="M4.5 5.4v5.2M11.5 10.6V6.5a2 2 0 00-2-2H7.5M8.8 3.2 7.5 4.5l1.3 1.3" />
    </Glyph>
  );
}

/** A pull request someone else wrote that this conversation reviews: an eye, so it never reads as the user's own PR. */
export function ReviewPullRequestIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
    </Glyph>
  );
}

/** A merged pull request: the branch has joined its base. */
export function MergedIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <circle cx="4.5" cy="3.8" r="1.6" />
      <circle cx="4.5" cy="12.2" r="1.6" />
      <circle cx="11.5" cy="9" r="1.6" />
      <path d="M4.5 5.4v5.2M4.5 5.4c0 2.2 1.8 3.6 5.4 3.6" />
    </Glyph>
  );
}

/** A pull request closed without merging. */
export function PullRequestClosedIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <circle cx="4.5" cy="3.8" r="1.6" />
      <circle cx="4.5" cy="12.2" r="1.6" />
      <circle cx="11.5" cy="12.2" r="1.6" />
      <path d="M4.5 5.4v5.2M11.5 7.5v3.1M10 2.5l3 3M13 2.5l-3 3" />
    </Glyph>
  );
}

export type PrCornerGlyphKind =
  'conflict' | 'ciFailed' | 'changesRequested' | 'ciRunning' | 'approvedBlocked' | 'ready' | 'behind' | 'autoMerge';

const PR_CORNER_PATHS: Record<PrCornerGlyphKind, ReactNode> = {
  conflict: (
    <>
      <path d="M7.1 2.3a1 1 0 0 1 1.8 0l5.5 9.6a1 1 0 0 1-.9 1.5H2.5a1 1 0 0 1-.9-1.5Z" />
      <path d="M8 6.5v2.5" />
    </>
  ),
  ciFailed: <path d="M4 4l8 8M12 4l-8 8" />,
  changesRequested: (
    <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H8l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" />
  ),
  ciRunning: <path d="M8 2.5a5.5 5.5 0 1 1-5.5 5.5" />,
  approvedBlocked: (
    <>
      <rect x="3" y="7.5" width="10" height="6.5" rx="1" />
      <path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2" />
    </>
  ),
  ready: <path d="m3 8.5 3.25 3.25L13 4.5" />,
  behind: <path d="M8 2.5v11M3.5 9 8 13.5 12.5 9" />,
  autoMerge: <path d="M9.5 1.5 3.5 9h4.5l-1.5 5.5 6-7.5H8Z" />,
};

/**
 * The small marks a PR icon carries in its corners (see PrStateIcon). Drawn heavier than the
 * 16px set, since they render at 6-8px where a 1.5 stroke disappears.
 */
export function PrCornerGlyph({ kind, size = 8 }: { kind: PrCornerGlyphKind; size?: number }) {
  return (
    <Glyph size={size} strokeWidth={2.5}>
      {PR_CORNER_PATHS[kind]}
    </Glyph>
  );
}

/** Opens in the user's own browser rather than anywhere in this app. */
export function ExternalLinkIcon() {
  return (
    <Glyph>
      <path d="M9.5 2.5h4v4M13.5 2.5 8 8M12 9.5v3a1 1 0 01-1 1H3.5a1 1 0 01-1-1V5a1 1 0 011-1h3" />
    </Glyph>
  );
}

/** Blank-chat suggestion: a framed picture, a sun over a hill. */
export function ImageIcon() {
  return (
    <Glyph>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <circle cx="6" cy="6.5" r="1.1" />
      <path d="M2.75 11.5 6.5 8.25l2.25 2 1.75-1.5 3 2.5" />
    </Glyph>
  );
}

/** Direct, the AI director: a clapperboard. */
export function ClapperIcon() {
  return (
    <Glyph>
      <rect x="2.5" y="7" width="11" height="6.5" rx="1" />
      <path d="M2.5 7 12.7 4a.8.8 0 0 1 1 .55l.3 1L3.1 8.8" />
      <path d="M6 6l1.2 1.6M9.4 5l1.2 1.6" />
    </Glyph>
  );
}

/** Blank-chat suggestion: a film frame with a play triangle. */
export function VideoIcon() {
  return (
    <Glyph>
      <rect x="2.5" y="3.5" width="11" height="9" rx="1.5" />
      <path d="M7 6.25v3.5L10 8z" />
    </Glyph>
  );
}

/** Blank-chat suggestion: a speech bubble carrying a short waveform. */
export function VoiceIcon() {
  return (
    <Glyph>
      <path d="M3.5 3h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5V11h-.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M6 6v2M8 5v4M10 6v2" />
    </Glyph>
  );
}

/** Blank-chat suggestion: a speaker sending out two arcs. */
export function SoundIcon() {
  return (
    <Glyph>
      <path d="M2.75 6.25h2L8 3.5v9l-3.25-2.75h-2z" />
      <path d="M10.25 6a3 3 0 0 1 0 4M12 4.25a5.5 5.5 0 0 1 0 7.5" />
    </Glyph>
  );
}

/** Blank-chat suggestion: a pair of beamed notes. */
export function MusicIcon() {
  return (
    <Glyph>
      <circle cx="4.75" cy="11.75" r="1.75" />
      <circle cx="11.25" cy="10.25" r="1.75" />
      <path d="M6.5 11.75V4.5l6.5-1.75v7.5" />
    </Glyph>
  );
}

/** Blank-chat suggestion: a pen nib writing a line. */
export function PenIcon() {
  return (
    <Glyph>
      <path d="M10.25 3.25 12.75 5.75 6 12.5H3.5V10z" />
      <path d="M9 13.25h4" />
    </Glyph>
  );
}

/** Blank-chat suggestion: a question in a speech bubble. */
export function AskIcon() {
  return (
    <Glyph>
      <path d="M3.5 3h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5V11h-.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M6.6 5.9a1.45 1.45 0 1 1 2 1.35c-.4.2-.6.45-.6.9" />
      <path d="M8 9.4v.05" />
    </Glyph>
  );
}

export function DocumentIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <path d="M4 1.75h5l3 3v9.5H4z" />
      <path d="M9 1.75v3h3M6 8h4M6 10.5h4" />
    </Glyph>
  );
}

/** A hosted model, as opposed to one on this computer or a saved server (ServerIcon). */
export function CloudIcon({ size }: { size?: number } = {}) {
  return (
    <Glyph size={size}>
      <path d="M4.75 12.5h6.75a2.75 2.75 0 0 0 .4-5.47 4 4 0 0 0-7.6-.9A3.2 3.2 0 0 0 4.75 12.5z" />
    </Glyph>
  );
}

/** The model pane's wireframe toggle: a cube drawn as edges only, hidden ones included. */
export function WireframeIcon() {
  return (
    <Glyph>
      <path d="M8 1.75 13.75 5v6L8 14.25 2.25 11V5z" />
      <path d="M2.25 5 8 8.25 13.75 5M8 8.25v6" />
      <path d="M8 1.75v6.5M2.25 11 8 8.25l5.75 2.75" strokeDasharray="1.5 1.5" strokeWidth="1" />
    </Glyph>
  );
}

/** The model pane's measure tool: a ruler laid across, with ticks. */
export function MeasureIcon() {
  return (
    <Glyph>
      <path d="M1.75 10.25 10.25 1.75l4 4-8.5 8.5z" />
      <path d="M4.5 7.5l1.5 1.5M6.75 5.25l1.5 1.5M9 3l1.5 1.5" strokeWidth="1" />
    </Glyph>
  );
}

/** The model pane's section tool: a cube with a plane cutting through it. */
export function SectionIcon() {
  return (
    <Glyph>
      <path d="M8 1.75 13.75 5v6L8 14.25 2.25 11V5z" />
      <path d="M1 8.75 8 5l7 3.75L8 12.5z" strokeWidth="1" />
    </Glyph>
  );
}

/** The model pane's exploded view: a cube split into pieces pushed apart from its centre. */
export function ExplodeIcon() {
  return (
    <Glyph>
      <path d="M5.5 1.75h5v3.5h-5zM1.75 9h4.5v5.25h-4.5zM9.75 9h4.5v5.25h-4.5z" />
      <path d="M8 6.75v1.5M6.75 8.25 6 8.75M9.25 8.25l.75.5" strokeWidth="1" />
    </Glyph>
  );
}

export function GridIcon() {
  return (
    <Glyph>
      <path d="M2 5.5h12M2 10.5h12M5.5 2v12M10.5 2v12" />
    </Glyph>
  );
}

export function MoonIcon() {
  return (
    <Glyph>
      <path d="M13.5 9.75A5.75 5.75 0 1 1 6.25 2.5a4.5 4.5 0 0 0 7.25 7.25z" />
    </Glyph>
  );
}

/** A sun: the model pane's lighting menu. */
export function SunIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06" />
    </Glyph>
  );
}

/** Camera framing: four corners around a point, for the model pane's view presets. */
export function FrameIcon() {
  return (
    <Glyph>
      <path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5" />
      <circle cx="8" cy="8" r="1.75" />
    </Glyph>
  );
}

export function RecordIcon() {
  return (
    <Glyph>
      <circle cx="8" cy="8" r="4" fill="currentColor" stroke="none" />
    </Glyph>
  );
}

export function MicIcon() {
  return (
    <Glyph>
      <rect x="6" y="2" width="4" height="7.5" rx="2" />
      <path d="M3.75 7.5a4.25 4.25 0 0 0 8.5 0M8 11.75V14M6 14h4" />
    </Glyph>
  );
}

/** The place rail's glyphs: 17px, one size up from the sidebar's, per the rail spec. */
const RAIL_GLYPH = 17;

export function RailChatIcon() {
  return (
    <Glyph size={RAIL_GLYPH}>
      <path d="M13.5 7.5c0 2.5-2.5 4.5-5.5 4.5a6.5 6.5 0 0 1-2-.3L3 13l.8-2.5a4.2 4.2 0 0 1-1.3-3C2.5 5 5 3 8 3s5.5 2 5.5 4.5z" />
    </Glyph>
  );
}

export function RailCodeIcon() {
  return (
    <Glyph size={RAIL_GLYPH}>
      <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
    </Glyph>
  );
}

/** A tray with an item landing in it: what is waiting on the user, across every place. */
export function RailAgentsIcon() {
  return (
    <Glyph size={RAIL_GLYPH}>
      <path d="M2.5 9.5h3l1 1.75h3l1-1.75h3" />
      <path d="M2.5 9.5v3a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3L12 4.5a1 1 0 0 0-.95-.7h-6.1a1 1 0 0 0-.95.7z" />
      <path d="M6.25 6.75h3.5" />
    </Glyph>
  );
}

/** A four-point spark: making something, rather than any one medium. */
export function RailStudioIcon() {
  return (
    <Glyph size={RAIL_GLYPH}>
      <path d="M8 2.5c.4 2.6 1.9 4.1 4.5 4.5-2.6.4-4.1 1.9-4.5 4.5-.4-2.6-1.9-4.1-4.5-4.5 2.6-.4 4.1-1.9 4.5-4.5z" />
      <path d="M12.5 11v2.5M11.25 12.25h2.5" />
    </Glyph>
  );
}

/** A window over a grid of tiles: the things replies made, kept. */
export function RailArtifactsIcon() {
  return (
    <Glyph size={RAIL_GLYPH}>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <path d="M2.5 6h11M6.5 6v7.5M6.5 9.75h7" />
    </Glyph>
  );
}

/** A folder: the Files place. */
export function RailFilesIcon() {
  return (
    <Glyph size={RAIL_GLYPH}>
      <path d="M2 4.5A1.5 1.5 0 013.5 3h2.4l1.3 1.6h5.3A1.5 1.5 0 0114 6.1v5.4A1.5 1.5 0 0112.5 13h-9A1.5 1.5 0 012 11.5z" />
    </Glyph>
  );
}

/** Two rooftops side by side: the Town place. */
export function RailTownIcon() {
  return (
    <Glyph size={RAIL_GLYPH}>
      <path d="M2 13.5V8l3.25-3L8.5 8v5.5" />
      <path d="M7 6.6V5l3.5-3L14 5v8.5H2" />
      <path d="M5.25 13.5V11M11 7.5v1.25" />
    </Glyph>
  );
}

/** The official Bob tile with the eyes cut out, tinted like the neighbouring rail glyphs. */
export function RailBobIcon() {
  const shapes = markShapes(RAIL_GLYPH);
  return (
    <svg width={RAIL_GLYPH} height={RAIL_GLYPH} viewBox="-1.25 -1.25 18.5 18.5" aria-hidden="true" focusable="false">
      <path d={symbolCutoutPath(shapes)} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}

export function KeyIcon() {
  return (
    <Glyph>
      <circle cx="5.5" cy="10.5" r="2.5" />
      <path d="M7.3 8.7L13 3m-2 2l1.5 1.5M9.5 6.5L11 8" />
    </Glyph>
  );
}

export function LockIcon() {
  return (
    <Glyph>
      <rect x="3" y="7" width="10" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 015 0v2" />
    </Glyph>
  );
}

export function UsersIcon() {
  return (
    <Glyph>
      <circle cx="6" cy="5.5" r="2.2" />
      <path d="M2 13c0-2.2 1.8-3.8 4-3.8s4 1.6 4 3.8" />
      <path d="M10.5 3.5a2.2 2.2 0 010 4M12 9.5c1.3.5 2 1.7 2 3.5" />
    </Glyph>
  );
}

export function LinkIcon() {
  return (
    <Glyph>
      <path d="M6.5 9.5l3-3M7 4.5l.8-.8a2.5 2.5 0 013.5 3.5l-.8.8M9 11.5l-.8.8a2.5 2.5 0 01-3.5-3.5l.8-.8" />
    </Glyph>
  );
}

export function ListIcon() {
  return (
    <Glyph>
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
    </Glyph>
  );
}

/** View counts: an open eye. */
export function EyeIcon() {
  return (
    <Glyph>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </Glyph>
  );
}

/** The filter popover's button: a funnel. */
export function FilterIcon() {
  return (
    <Glyph>
      <path d="M2.5 3.5h11l-4.25 5v4l-2.5 1v-5z" />
    </Glyph>
  );
}

/** Desktop-width preview: a screen on its stand. */
export function MonitorIcon() {
  return (
    <Glyph>
      <rect x="2" y="3" width="12" height="8" rx="1.25" />
      <path d="M8 11v2.5M5.5 13.5h5" />
    </Glyph>
  );
}
