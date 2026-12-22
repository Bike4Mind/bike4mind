import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import Link from '@mui/joy/Link';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { useNavigate } from '@tanstack/react-router';
import {
  HOST_STOPPED_LABEL,
  HOST_STOPPED_STOP,
  isTurnBudgetStop,
  lastBoundaryIndex,
  RUN_BUDGET_STOP,
  SERVER_CREDENTIALS_STOP,
  sentWhileWorking,
  SESSION_EXPIRED_STOP,
  type ChatMessage,
  type ChatToolCall,
} from '@shared/chat';
import { modelEditSummary } from '@shared/modelEdit';
import { openingDelegatedTask, splitTaskPreamble } from '@shared/taskPreamble';
import {
  editWarnings,
  regenerableReply,
  turnsChangedThings,
  typedText,
  type RewindWarning,
} from '@shared/threadRewind';
import { ArtifactList } from './ArtifactCard';
import { presentReply } from './codeStream';
import { CopyMessageButton, revealCopyButtonSx } from './CopyMessageButton';
import { ExportReplyButton } from './ExportReplyButton';
import { DelegatedTaskCard } from './DelegatedTaskCard';
import { LinkifiedText } from './ExternalLink';
import { ReasoningRow } from './ReasoningRow';
import { EditMessageButton, PromptEditor, RegenerateButton } from './RewindControls';
import { OPTIMISTIC_ID_PREFIX } from './arrivedMessage';
import { failureAnchor, type AutoCompaction } from './autoCompaction';
import { TurnStatus } from './TurnStatus';
import { AttachmentRow } from './Attachments';
import { ChevronIcon, ClockIcon } from './icons';
import { contentColumnSx, scrollingColumnHostSx } from './layout';
import { ReplyMarkdown } from './markdown/ReplyMarkdown';
import { FindBar } from './FindBar';
import { FIND_CURRENT_HIGHLIGHT, FIND_HIGHLIGHT } from './findHighlight';
import { ThreadFindContext, useRevealFindTarget } from './ThreadFindContext';
import { drawnRoundText, messageScope, roundScope } from './threadFind';
import { useThreadFind } from './useThreadFind';
import { SelectionActions } from './SelectionActions';
import { automaticSummary, displayText, relaySummaryParts } from './relayRows';
import { MentionedText, SessionLink } from './SessionLink';
import { ChildReportCard } from './ChildReportCard';
import { childCardLayout, type ChildCardsLive } from './childCardLayout';
import { ChildSessionCards } from './ChildSessionCards';
import { ChangeContextSizeLink } from './localContextLink';
import { callsIn, roundsOf } from './replyRounds';
import { skillChipColor, skillSourceLabel } from './skillMenu';
import { useShowDollarCosts } from './costDisplay';
import { describeReplyCost, formatCreditsSpent, type TurnProgress } from './statusLine';
import { describeReplyStats, FOOTER_STATS, footerSeparator, messageStats, statLabel } from './replyStats';
import { useReplyStatsPrefs } from './replyStatsPrefs';
import { railGroupId, ReplyStatsRail, turnGridSx, useRailDrawn } from './ReplyStatsRail';
import { clampWindow, extendWindow, initialWindow, WINDOW_STEP, type ThreadWindow } from './threadWindow';
import { ToolCallList, type MoveCallToBackground, type RespondToApproval } from './ToolCallList';
import { OrphanVideoJobs } from './VideoJobCard';
import type { ModelSwitch, ModelSwitches } from './modelSources';
import { ModelSwitchDivider } from './ModelSwitchDivider';
import { WebFileRow, WebMediaList } from './WebParts';
import { isWebMirroredId } from '@shared/claudeImport';
import { numberTurnSources } from '@shared/webSearch';
import { TurnSourcesContext } from './CitationChip';
import { citedSources, withSourcesBlock } from '@shared/replySources';
import { ReplySources } from './ReplySources';
import { RunBudgetRaiseRow } from './orchestrator/RunBudgetRaiseRow';

/** What each budget the agent loop enforces is called in the thread. See isTurnBudgetStop. */
const BUDGET_STOP_LABELS: Record<string, string> = {
  tool_turn_limit: 'Paused after a lot of tool calls',
  turn_time_limit: 'Paused after running a long time',
  tool_stall_limit: 'Paused after repeating the same step',
};

/**
 * Why a reply ended, when that was not simply the model finishing.
 *
 * A budget stop is drawn beside Continue rather than on its own, so the row says "here is what
 * happened and here is what to do about it" - the chip alone read as a dead end, which is
 * exactly what it no longer is.
 */
/**
 * The reply a run-budget pause stopped, when only app notices (an agent's report, a waiting
 * notice) landed under it: its raise row is still the way the run resumes, so it stays on offer.
 */
export function budgetPausedReplyIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'assistant') return message.stopReason === RUN_BUDGET_STOP ? index : -1;
    if (!message.system) return -1;
  }
  return -1;
}

function StopReasonRow({
  reason,
  onContinue,
  sessionId,
  modelId,
}: {
  reason?: string;
  onContinue?: () => void;
  sessionId?: string | null;
  modelId?: string;
}) {
  // Continue alone would be refused again: only a raise resumes the run. Offered on the last turn only.
  if (reason === RUN_BUDGET_STOP) {
    return onContinue && sessionId ? <RunBudgetRaiseRow sessionId={sessionId} /> : null;
  }
  if (reason === 'max_tokens') {
    return (
      <Chip size="sm" color="warning" variant="soft" sx={{ mt: 1 }} data-testid="chat-truncated-chip">
        Cut off at the length limit
      </Chip>
    );
  }
  if (isTurnBudgetStop(reason)) {
    return (
      <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }} flexWrap="wrap" useFlexGap>
        <Chip size="sm" color="warning" variant="soft" data-testid="chat-tool-limit-chip">
          {BUDGET_STOP_LABELS[reason as string]}
        </Chip>
        {onContinue && (
          <Button size="sm" variant="soft" color="primary" onClick={onContinue} data-testid="chat-continue-reply-btn">
            Continue
          </Button>
        )}
      </Stack>
    );
  }
  // No Continue: the next request would carry the same oversized conversation and fail the same
  // way, and a button that cannot work is worse than no button. Says what to do instead.
  if (reason === 'context_limit') {
    return (
      <Stack
        direction="row"
        spacing={1}
        alignItems="center"
        sx={{ mt: 1 }}
        flexWrap="wrap"
        useFlexGap
        data-testid="chat-context-limit-row"
      >
        <Chip size="sm" color="warning" variant="soft" data-testid="chat-context-limit-chip">
          Stopped - this conversation filled the model's context. Start a new one to carry on.
        </Chip>
        <ChangeContextSizeLink modelId={modelId} />
      </Stack>
    );
  }
  if (reason === SESSION_EXPIRED_STOP) {
    return (
      <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }} flexWrap="wrap" useFlexGap>
        <Chip size="sm" color="neutral" variant="soft" data-testid="chat-session-expired-chip">
          Paused - sign in again, then continue
        </Chip>
        {onContinue && (
          <Button size="sm" variant="soft" color="primary" onClick={onContinue} data-testid="chat-continue-reply-btn">
            Continue
          </Button>
        )}
      </Stack>
    );
  }
  if (reason === HOST_STOPPED_STOP) {
    return (
      <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }} flexWrap="wrap" useFlexGap>
        <Chip size="sm" color="warning" variant="soft" data-testid="chat-host-stopped-chip">
          {HOST_STOPPED_LABEL}
        </Chip>
        {onContinue && (
          <Button size="sm" variant="soft" color="primary" onClick={onContinue} data-testid="chat-continue-reply-btn">
            Continue
          </Button>
        )}
      </Stack>
    );
  }
  if (reason === SERVER_CREDENTIALS_STOP) return <ServerCredentialsRow />;
  if (reason === 'aborted') {
    return (
      <Chip size="sm" color="neutral" variant="soft" sx={{ mt: 1 }} data-testid="chat-stopped-chip">
        Stopped
      </Chip>
    );
  }
  return null;
}

function ServerCredentialsRow() {
  const navigate = useNavigate();
  return (
    <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }} flexWrap="wrap" useFlexGap>
      <Chip size="sm" color="warning" variant="soft" data-testid="chat-server-credentials-chip">
        The model server wants new credentials
      </Chip>
      <Button
        size="sm"
        variant="soft"
        color="primary"
        onClick={() => void navigate({ to: '/settings', search: { section: 'models', setting: 'model-servers' } })}
        data-testid="chat-server-credentials-btn"
      >
        Open Model servers
      </Button>
    </Stack>
  );
}

const messageTimeFormatter = new Intl.RelativeTimeFormat('en', { numeric: 'always' });
const messageTimeUnits = [
  ['year', 365 * 24 * 60 * 60],
  ['month', 30 * 24 * 60 * 60],
  ['week', 7 * 24 * 60 * 60],
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
] as const;

function showMessageTime(event: MouseEvent<HTMLElement>, createdAt: string) {
  const seconds = Math.max(0, (Date.now() - Date.parse(createdAt)) / 1000);
  const unit = messageTimeUnits.find(([, length]) => seconds >= length);
  event.currentTarget.title = Number.isNaN(seconds)
    ? ''
    : unit
      ? messageTimeFormatter.format(-Math.floor(seconds / unit[1]), unit[0])
      : 'just now';
}

const COMPACT_CLAMP_LINES = 6;
const COMPACT_CLAMP_CHARS = 360;

/**
 * A prompt in a narrow thread (the agent drawer): the injected task preamble is folded behind a toggle,
 * and a long prompt is clamped to a few lines with Show more.
 */
function CompactUserText({ message }: { message: ChatMessage }) {
  const split = splitTaskPreamble(message.content);
  const text = split ? split.task : message.content;
  const long = text.length > COMPACT_CLAMP_CHARS || text.split('\n').length > COMPACT_CLAMP_LINES;
  const [expanded, setExpanded] = useState(false);
  const [preambleShown, setPreambleShown] = useState(false);
  return (
    <Stack spacing={0.5} sx={{ minWidth: 0 }}>
      {split && (
        <Box>
          <Link
            component="button"
            level="body-xs"
            color="neutral"
            aria-expanded={preambleShown}
            onClick={() => setPreambleShown(current => !current)}
            data-testid="chat-message-user-preamble-toggle"
          >
            {preambleShown ? 'Hide workspace note' : 'Workspace note'}
          </Link>
          {preambleShown && (
            <Typography
              level="body-xs"
              textColor="text.tertiary"
              sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', mt: 0.25 }}
              data-testid="chat-message-user-preamble"
            >
              {split.preamble}
            </Typography>
          )}
        </Box>
      )}
      <Typography
        level="body-sm"
        sx={{
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          ...(long && !expanded
            ? {
                display: '-webkit-box',
                WebkitLineClamp: COMPACT_CLAMP_LINES,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }
            : {}),
        }}
        data-testid="chat-message-user-text"
        data-find-scope={messageScope(message.id)}
      >
        <MentionedText text={text} />
      </Typography>
      {long && (
        <Link
          component="button"
          level="body-xs"
          aria-expanded={expanded}
          onClick={() => setExpanded(current => !current)}
          sx={{ alignSelf: 'flex-start' }}
          data-testid="chat-message-user-more-btn"
        >
          {expanded ? 'Show less' : 'Show more'}
        </Link>
      )}
    </Stack>
  );
}

/**
 * The user's own turn: a right-aligned bubble, narrower than the column so the alignment
 * reads as "mine" at a glance even when the text is long.
 *
 * Copy takes what the bubble shows: on a skill turn that is the invocation the user typed,
 * not the expanded body folded away under it.
 */
const UserTurn = memo(function UserTurn({
  message,
  sessionId,
  editWarning,
  editDisabled = false,
  onEdit,
  compact = false,
}: {
  message: ChatMessage;
  sessionId: string | null;
  /** A narrow thread: fold the task preamble and clamp a long prompt. */
  compact?: boolean;
  /** Set on a prompt the user typed and main has stored; absent, there is no Edit. */
  editWarning?: RewindWarning;
  /** A turn is running; Edit waits for it. */
  editDisabled?: boolean;
  onEdit?: (messageId: string, text: string) => Promise<boolean>;
}) {
  // A point-and-edit turn shows its parts as a chip; its close-up went to the model, not the bubble.
  const modelEdit = modelEditSummary(message.notes);
  const attachments = (message.attachments ?? []).filter(
    attachment => !(modelEdit?.closeup && attachment.kind === 'image' && attachment.name === modelEdit.closeup)
  );
  const skill = message.skill;
  const [expanded, setExpanded] = useState(false);
  const copyText = typedText(message);
  const [editing, setEditing] = useState(false);
  const editable = editWarning !== undefined && onEdit !== undefined;

  if (editable && editing) {
    return (
      <Stack direction="row" justifyContent="flex-end">
        <PromptEditor
          initialText={copyText}
          warning={editWarning}
          disabled={editDisabled}
          onCancel={() => setEditing(false)}
          onSend={async text => {
            const sent = await onEdit(message.id, text);
            // Sent, this turn is replaced and unmounts; refused, the editor stays with the text.
            if (sent) setEditing(false);
            return sent;
          }}
        />
      </Stack>
    );
  }

  const bubble = (
    <Stack direction="row" justifyContent="flex-end" alignItems="flex-end" spacing={0.5} sx={revealCopyButtonSx}>
      {editable && <EditMessageButton disabled={editDisabled} onClick={() => setEditing(true)} />}
      {copyText && <CopyMessageButton text={copyText} testId="chat-message-user-copy-btn" />}
      <Sheet
        variant="soft"
        color="primary"
        sx={{ px: 2, py: 1.25, borderRadius: 'lg', maxWidth: '85%', minWidth: 0 }}
        data-testid="chat-message-user"
        onMouseEnter={event => showMessageTime(event, message.createdAt)}
      >
        {/* Above the text, matching the composer: what was handed over, then what was asked
            about it. Not removable here - the turn has been sent. */}
        {attachments.length > 0 && (
          <Box sx={{ mb: message.content ? 1 : 0 }}>
            <AttachmentRow sessionId={sessionId} attachments={attachments} />
          </Box>
        )}
        {(message.web?.files?.length ?? 0) > 0 && (
          <Box sx={{ mb: message.content ? 1 : 0 }}>
            <WebFileRow sessionId={sessionId} message={message} />
          </Box>
        )}
        {modelEdit && modelEdit.parts.length > 0 && (
          <Chip
            size="sm"
            variant="outlined"
            color="primary"
            sx={{ mb: 0.75, maxWidth: '100%' }}
            data-testid="chat-message-model-edit-chip"
          >
            Editing: {modelEdit.parts.join(', ')}
          </Chip>
        )}

        {/* A skill turn shows the INVOCATION, because that is the sentence the user wrote. The
            expanded body is what was sent and stays reachable, folded away: a page of someone
            else's instructions where a one-line prompt belongs makes the thread unreadable, and
            hiding it outright would leave no way to see what the model was actually told. */}
        {skill ? (
          <Stack spacing={0.75} sx={{ minWidth: 0 }}>
            <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
              <Typography level="title-sm" data-testid="chat-message-skill">
                /{skill.name}
                {skill.args ? ` ${skill.args}` : ''}
              </Typography>
              <Chip size="sm" variant="soft" color={skillChipColor(skill.source)} data-testid="chat-message-skill-chip">
                {skillSourceLabel(skill.source)} skill
              </Chip>
            </Stack>
            <Box>
              <Typography
                level="body-xs"
                sx={{ cursor: 'pointer', textDecoration: 'underline' }}
                onClick={() => setExpanded(current => !current)}
                data-testid="chat-message-skill-toggle"
              >
                {expanded ? 'Hide what was sent' : 'Show what was sent'}
              </Typography>
              {expanded && (
                <Typography level="body-xs" sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', mt: 0.5 }}>
                  <LinkifiedText text={message.content} />
                </Typography>
              )}
            </Box>
          </Stack>
        ) : (
          /* Literal, where a reply is markdown: this is what the user typed, and rendering it
             would change it. In a Code session they type paths and identifiers, and
             some_file_name would come back as some<em>file</em>name with the underscores eaten.
             A reply is a model writing markdown on purpose; this is not. Urls are the one
             thing picked out of it, and only to be made clickable. */
          message.content &&
          (compact ? (
            <CompactUserText message={message} />
          ) : (
            <Typography
              level="body-sm"
              sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
              data-testid="chat-message-user-text"
              data-find-scope={messageScope(message.id)}
            >
              <MentionedText text={message.content} />
            </Typography>
          ))
        )}
      </Sheet>
    </Stack>
  );

  // Below the bubble, not in it: how the message was delivered, not what the user wrote.
  if (!sentWhileWorking(message)) return bubble;
  return (
    <Stack spacing={0.25}>
      {bubble}
      <Typography
        level="body-xs"
        textColor="text.tertiary"
        startDecorator={<ClockIcon size={12} />}
        sx={{ alignSelf: 'flex-end' }}
        data-testid="chat-message-user-midturn"
      >
        Sent while working
      </Typography>
    </Stack>
  );
});

/**
 * Marks the cost row for the `:hover` rule on the turn around it. A class rather than a child
 * selector so the rule survives any wrapper that gets put between the two.
 */
const REPLY_COST_CLASS = 'b4m-reply-cost';

/**
 * What this reply cost, read off the usage the message already carries.
 *
 * Quiet until the turn is hovered, and out of the flow while it is: a thread runs to hundreds of
 * replies, and a row that reserved its line would grow every one of them by a line to show a
 * figure nobody is looking at. Sitting in the gap under the turn, it shifts nothing either way.
 *
 * There is no React state here on purpose. Hover tracked in state - here or, far worse, in the
 * thread above - is a render per mouse move across a transcript that can be hundreds of turns
 * long. The parent's `:hover` does the same job for nothing; see AssistantTurn.
 *
 * Nothing at all when the server reported no credits and the reply has no stat to show. Absent is
 * not zero - a turn that failed, and every reply stored before this was captured, would otherwise
 * claim to have been free.
 *
 * Where the stats rail is off or does not fit, the reply's stats are here instead: speed, total, a
 * long model load and thinking time on the line where ticked in Settings, then the credits, and all
 * of them in the title.
 */
function ReplyCost({ message }: { message: ChatMessage }) {
  const showDollars = useShowDollarCosts();
  const { hidden } = useReplyStatsPrefs();
  const credits = formatCreditsSpent(message.usage);
  const rows = messageStats(message);
  const named = FOOTER_STATS.flatMap(([id, name]) => {
    const row = hidden.has(id) ? undefined : rows.find(candidate => candidate.id === id);
    if (!row) return [];
    const label = statLabel(row);
    return [{ id, label, text: name(row.value, label) }];
  });
  if (!credits && named.length === 0) return null;
  const details = [describeReplyCost(message.usage, showDollars), describeReplyStats(rows)].filter(
    (line): line is string => line !== null
  );
  const parts = [
    ...named.map(({ id, label, text }, index) => ({
      join: footerSeparator(named[index - 1]?.id, id, label),
      node: (
        <span key={id} data-testid={`chat-message-stat-${id}`}>
          {text}
        </span>
      ),
    })),
    ...(credits ? [{ join: ' \xb7 ', node: <span key="credits">{credits}</span> }] : []),
  ];

  return (
    <Typography
      level="body-xs"
      textColor="text.tertiary"
      className={REPLY_COST_CLASS}
      // Native, like the turn status line's own split: a Joy tooltip per reply would mount a
      // popper for every turn in the thread to serve the one the pointer is over.
      title={details.length > 0 ? details.join('\n') : undefined}
      sx={{
        position: 'absolute',
        top: '100%',
        right: 0,
        // Clear of Copy, which sits at the other end of the same gap.
        maxWidth: 'calc(100% - 40px)',
        mt: 0.5,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      }}
      data-testid="chat-message-cost"
    >
      {parts.flatMap(({ join, node }, index) => (index === 0 ? [node] : [join, node]))}
    </Typography>
  );
}

/**
 * The assistant's turn: set flush in the column with no bubble around it.
 *
 * A reply can run for screens, and a container drawn around that much text reads as a wall
 * rather than as prose; the right-aligned user bubble is what separates the two speakers.
 *
 * Nothing here reports that a reply is on its way. The status line under the transcript does
 * that for the whole turn, and a spinner in the thread as well would be the same fact twice.
 *
 * The hover rule for the cost lives here rather than on the row it reveals, because CSS is what
 * keeps it free: see ReplyCost. Copy is revealed the same way and sits opposite it, in the gap
 * under the turn. It copies `content`, the markdown source of every round's prose, and is not
 * offered while the reply is still being written.
 *
 * With the stats rail on, the reply's stats sit left of it and the cost moves there with them,
 * leaving Copy alone in the gap. The rail runs on beside what follows a short reply; see railRows.
 *
 * Memoized, as every turn is: a streaming reply re-renders the thread once a frame, and only the
 * last turn's props change on those frames.
 */
/** What a web reply's image was asked for, from its image-generation step; its caption. */
function imagePromptOf(calls: readonly ChatToolCall[]): string {
  const prompt = calls.find(call => call.name === 'image_generation')?.input.prompt;
  return typeof prompt === 'string' && prompt.trim() ? prompt.trim() : 'Generated image';
}

const AssistantTurn = memo(function AssistantTurn({
  message,
  onRespond,
  onMove,
  onContinue,
  onRegenerate,
  regenerateWarns = false,
  onExportReply,
  sessionId,
  allowHostsIn,
  status,
  live = false,
  skipRounds = 0,
  rail = false,
}: {
  message: ChatMessage;
  /** Absent unless this is the last reply and nothing is running; see MessageThread. */
  onRegenerate?: () => void;
  /** The reply's tools changed things, so Regenerate asks first. */
  regenerateWarns?: boolean;
  /** Absent where no toast can report the outcome; see MessageThread. */
  onExportReply?: (messageId: string) => void;
  /** The open conversation, for the controls a stopped turn offers; absent with none open. */
  sessionId?: string | null;
  /**
   * The open conversation, on every stored reply: a row's "Allow <host> for this project" names it. Absent on the
   * reply still streaming, which main has not stored yet, so it could not find the call.
   */
  allowHostsIn?: string;
  onRespond: RespondToApproval;
  /** Absent with no conversation open; the running-command control is then not drawn. */
  onMove?: MoveCallToBackground;
  /** The reply still streaming: its last round may end in code that is still being written. */
  live?: boolean;
  /** Absent unless this is the turn a Continue would resume; see MessageThread. */
  onContinue?: () => void;
  /** What this turn is doing, while it is the one in flight; see MessageThread. */
  status?: ReactNode;
  /** Leading stored rounds not drawn yet, when the thread's window ends inside this reply. */
  skipRounds?: number;
  /** MessageThread draws the stats rail beside the reply, so there is no hover footer. */
  rail?: boolean;
}) {
  const railDrawn = useRailDrawn(message.id) && rail;
  const webMirrored = !!message.web || isWebMirroredId(message.id);
  const toolCalls = message.toolCalls ?? [];
  const sources = useMemo(() => numberTurnSources(toolCalls), [toolCalls]);
  const rounds = roundsOf(message);
  // Hidden from the front of the WHOLE list rather than drawn from a slice of it, so a round
  // keeps its key as the window grows over it: re-keyed, every round would re-parse and every
  // tool row the reader had opened would remount closed.
  const first = skipRounds > 0 ? Math.max(0, rounds.length - ((message.rounds?.length ?? 0) - skipRounds)) : 0;

  return (
    <Box
      sx={{
        minWidth: 0,
        position: 'relative',
        [`& .${REPLY_COST_CLASS}`]: { opacity: 0, pointerEvents: 'none', transition: 'opacity 120ms' },
        [`&:hover .${REPLY_COST_CLASS}`]: { opacity: 1, pointerEvents: 'auto' },
        ...revealCopyButtonSx,
        borderRadius: 'sm',
        transition: 'box-shadow 0.4s ease-out, background-color 0.4s ease-out',
        '&[data-report-highlight]': {
          boxShadow: '0 0 0 6px var(--joy-palette-warning-softBg)',
          bgcolor: 'warning.softBg',
        },
      }}
      data-testid="chat-message-assistant"
      onMouseEnter={event => showMessageTime(event, message.createdAt)}
      // The orchestrator's "Read the report" scrolls to and highlights the one with its summary's id.
      data-assistant-reply
      data-message-id={message.id}
      data-reply
      // The rail comes before the reply for the grid's placement; this reads it after the reply.
      {...(railDrawn ? { 'aria-owns': railGroupId(message.id) } : {})}
    >
      {/* The turn in the order it happened: each round's prose, then the tools that round went
          on to run, then the next round's prose. A reply that touched six files across ten
          rounds is a narrative, and every row piled up after every word is not that narrative. */}
      {rounds.slice(first).map((round, offset) => {
        const index = first + offset;
        const streaming = live && index === rounds.length - 1;
        // Through drawnRoundText so find-in-chat counts the same text this draws.
        const presented = presentReply(drawnRoundText(message, round.text), streaming);
        return (
          // The gap lives here rather than as a blank line inside the text, so a round that ran
          // tools and said nothing does not leave an empty paragraph behind.
          <Box key={index} sx={{ mt: offset === 0 ? 0 : 1.5 }} data-testid="chat-message-round">
            {/* Above the prose, because that is where it happened: the model thought, then
                wrote. Never on the round still streaming - the status line is already speaking
                for that one, and this would be its second copy. See ReasoningRow. */}
            {!streaming && round.reasoning && <ReasoningRow reasoning={round.reasoning} />}

            {/* Per round rather than over the whole reply, which is also what keeps a code fence
                from leaking: a block opened in one round cannot swallow the next round's prose,
                because the next round is a parse of its own. */}
            {presented.text.length > 0 && (
              <Box data-find-scope={roundScope(message.id, index)}>
                <TurnSourcesContext.Provider value={sources}>
                  <ReplyMarkdown text={presented.text} streaming={streaming} />
                </TurnSourcesContext.Provider>
              </Box>
            )}
            {presented.unfinishedArtifact !== null && (
              <Typography level="body-sm" color="warning" sx={{ mt: 1 }} data-testid="chat-unfinished-artifact">
                {presented.unfinishedArtifact
                  ? `The artifact "${presented.unfinishedArtifact}" was cut off before it was finished, so it was not saved.`
                  : 'An artifact was cut off before it was finished, so it was not saved.'}
              </Typography>
            )}
            <ToolCallList
              calls={callsIn(round, toolCalls)}
              onRespond={onRespond}
              {...(onMove ? { onMove } : {})}
              {...(sessionId ? { sessionId } : {})}
              {...(allowHostsIn ? { allowHostsIn } : {})}
            />
          </Box>
        );
      })}

      {/* After both, because an artifact is what the turn produced rather than part of how it
          got there. `content` has already had the markup removed, so nothing is shown twice. */}
      {!live && !webMirrored && <ReplySources sources={citedSources(message.content, sources)} />}

      <ArtifactList artifacts={message.artifacts ?? []} showPublish={!webMirrored} />

      {(message.web?.media?.length ?? 0) > 0 && (
        <WebMediaList sessionId={sessionId ?? null} message={message} caption={imagePromptOf(toolCalls)} />
      )}

      {/* A paused turn says so in its stop row; the window's re-auth notice carries the why. */}
      {message.error && message.stopReason !== SESSION_EXPIRED_STOP && (
        <Alert size="sm" color="danger" variant="soft" sx={{ mt: 1 }} data-testid="chat-message-error">
          {message.error}
        </Alert>
      )}

      {/* message.model is the model the reply started on; a reply continued on another model
          names its stopping model on its last stored round. A request that overflowed before
          producing anything stores no round, so that case still falls back to an earlier model. */}
      <StopReasonRow
        reason={message.stopReason}
        onContinue={onContinue}
        sessionId={sessionId}
        modelId={message.rounds?.at(-1)?.model ?? message.model}
      />

      {/* Last, under the reply it describes, which is where the eye already is while a turn
          runs. It lived in the composer before and read as a property of the input box rather
          than of the answer being written. */}
      {status && <Box sx={{ mt: 1 }}>{status}</Box>}

      {!rail && <ReplyCost message={message} />}

      {!live && (message.content.trim().length > 0 || onRegenerate) && (
        <Box sx={{ position: 'absolute', top: '100%', left: 0, display: 'flex', alignItems: 'center', gap: 0.5 }}>
          {message.content.trim().length > 0 && (
            <CopyMessageButton
              text={withSourcesBlock(message.content, sources)}
              testId="chat-message-assistant-copy-btn"
            />
          )}
          {message.content.trim().length > 0 && !message.error && onExportReply && (
            <ExportReplyButton onExport={() => onExportReply(message.id)} />
          )}
          {onRegenerate && <RegenerateButton onRegenerate={onRegenerate} changes={regenerateWarns} />}
        </Box>
      )}
    </Box>
  );
});

/**
 * A message the app put in the thread rather than either speaker: a spawned session reporting
 * back to the conversation that started it, or a notice about work the host stopped under.
 *
 * Centred and quiet, on neither side of the conversation, because it is neither: drawn as a
 * user bubble it would read as something the user typed, and as an assistant turn as something
 * the model said. Both would be a lie about where the text came from.
 */
const SystemTurn = memo(function SystemTurn({ message }: { message: ChatMessage }) {
  if (message.sideChatOf) return <SideChatOpening message={message} from={message.sideChatOf} />;
  if (message.childReport) return <ChildReportCard message={message} report={message.childReport} />;
  return (
    <Sheet
      variant="soft"
      color="neutral"
      sx={{ px: 2, py: 1.25, borderRadius: 'md' }}
      data-testid="chat-message-system"
    >
      <Typography level="body-xs" textColor="text.tertiary" sx={{ fontWeight: 'lg', mb: 0.5 }}>
        {message.hostStopped ? 'After the host stopped' : 'From a session you started'}
      </Typography>
      <Typography
        level="body-sm"
        sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
        data-find-scope={messageScope(message.id)}
      >
        <LinkifiedText text={displayText(message)} />
      </Typography>
    </Sheet>
  );
});

/**
 * The note a side chat opens with: which conversation it branched from, linked so the user can
 * go back, and the passage it is about. The model's copy (`content`) also carries an excerpt of
 * that conversation, which the user has already read there.
 */
function SideChatOpening({ message, from }: { message: ChatMessage; from: { sessionId: string; title: string } }) {
  return (
    <Sheet
      variant="soft"
      color="neutral"
      sx={{ px: 2, py: 1.25, borderRadius: 'md' }}
      data-testid="chat-message-side-chat-opening"
    >
      <Typography level="body-xs" textColor="text.tertiary" sx={{ fontWeight: 'lg', mb: 0.5 }}>
        Side chat from{' '}
        <SessionLink sessionId={from.sessionId} testId="side-chat-parent-link">
          {from.title}
        </SessionLink>
      </Typography>
      <Box data-find-scope={messageScope(message.id)}>
        <ReplyMarkdown text={displayText(message)} />
      </Box>
    </Sheet>
  );
}

/**
 * A message another conversation sent here with session_send.
 *
 * Drawn as a collapsed row rather than as a turn, for the reason a tool call is: it is how this
 * conversation got somewhere, not part of what was said in it. The distinction that matters is
 * from a USER message - these words were written by a model in another session, and a bubble on
 * the user's side of the thread would be a straightforward lie about who said them. So it sits
 * behind the same left rule the tool rows use, names the sender in the summary, and keeps the
 * full text one click away.
 */
const RelayTurn = memo(function RelayTurn({ message }: { message: ChatMessage }) {
  const { lead, sender, tail } = relaySummaryParts(message);
  const fromSessionId = message.relay?.fromSessionId;
  const summary = (
    <>
      {lead}
      {fromSessionId ? (
        <SessionLink sessionId={fromSessionId} testId="relay-sender-link">
          {sender}
        </SessionLink>
      ) : (
        sender
      )}
      {tail}
    </>
  );
  return <CollapsedTurn message={message} summary={summary} kind="relay" />;
});

/**
 * A turn the app started on the user's standing instruction (auto-fix on a PR). Drawn like a
 * relay, and for the same reason: the user did not type it, and a bubble on their side of the
 * thread would say they had. The summary names auto-fix first so that is the first thing read.
 */
const AutomaticTurn = memo(function AutomaticTurn({ message }: { message: ChatMessage }) {
  return <CollapsedTurn message={message} summary={automaticSummary(message)} kind="automatic" />;
});

function CollapsedTurn({
  message,
  summary,
  kind,
}: {
  message: ChatMessage;
  summary: ReactNode;
  kind: 'relay' | 'automatic';
}) {
  const [open, setOpen] = useState(false);
  useRevealFindTarget(
    target => target.messageId === message.id,
    () => setOpen(true)
  );

  return (
    <Box sx={{ borderLeft: '2px solid', borderColor: 'divider', pl: 1.25 }}>
      <Box
        component="details"
        open={open}
        onToggle={event => setOpen(event.currentTarget.open)}
        data-testid={`chat-message-${kind}`}
        data-from={message.relay?.fromSessionId}
      >
        <Stack
          component="summary"
          direction="row"
          spacing={0.75}
          alignItems="center"
          sx={{
            cursor: 'pointer',
            listStyle: 'none',
            py: 0.25,
            color: 'text.tertiary',
            '&::-webkit-details-marker': { display: 'none' },
            '&:hover': { color: 'text.secondary' },
          }}
          data-testid={`chat-message-${kind}-summary`}
        >
          <Typography level="body-xs" textColor="inherit" noWrap sx={{ minWidth: 0 }}>
            {summary}
          </Typography>
          <Box sx={{ display: 'flex', opacity: 0.6 }}>
            <ChevronIcon open={open} />
          </Box>
        </Stack>

        <Typography
          level="body-sm"
          sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', pt: 0.5, pb: 0.5 }}
          textColor="text.secondary"
          data-testid={`chat-message-${kind}-body`}
          data-find-scope={messageScope(message.id)}
        >
          <LinkifiedText text={kind === 'automatic' ? message.content : displayText(message)} />
        </Typography>
      </Box>
    </Box>
  );
}

const COMPACTING_LABEL = 'Compacting conversation - context limit reached';

/**
 * Where the turn line will appear once the reply starts, so the wait before it has a clock too.
 * Reports whether it is in view: the composer offers a way back to it when it is not.
 */
function CompactingRow({
  startedAt,
  host,
  onInView,
}: {
  startedAt: number;
  host: RefObject<HTMLDivElement | null>;
  onInView: ((inView: boolean) => void) | undefined;
}) {
  const row = useRef<HTMLDivElement>(null);
  const report = useRef(onInView);
  report.current = onInView;

  useEffect(() => {
    const target = row.current;
    const root = host.current;
    if (!target || !root || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      entries => {
        const entry = entries[entries.length - 1];
        if (entry) report.current?.(entry.isIntersecting);
      },
      { root }
    );
    observer.observe(target);
    return () => {
      observer.disconnect();
      // Nothing is out of view once the row is gone.
      report.current?.(true);
    };
  }, [host]);

  return (
    <Box ref={row} data-testid="chat-compact-status">
      <TurnStatus turn={{ startedAt, tokens: null }} activity={{ kind: 'tool', label: COMPACTING_LABEL }} />
    </Box>
  );
}

/** The turn went out uncompacted; said under the prompt it was for, where the user is looking. */
function CompactFailedRow({ error }: { error: string }) {
  return (
    <Alert size="sm" color="warning" variant="soft" sx={{ whiteSpace: 'pre-line' }} data-testid="chat-compact-failed">
      {`Couldn't compact, so this went out with the whole conversation. ${error}`}
    </Alert>
  );
}

/**
 * The divider a `/clear` or `/compact` left behind.
 *
 * Drawn across the column rather than as a turn, because it is not one: it is the line the model
 * no longer reads past. The wording says that and nothing stronger - nothing was deleted, and a
 * user who reads "cleared" as "gone" would not go looking for the disclosure above it that still
 * holds every message.
 *
 * A compaction's summary is shown in full rather than folded away. It is the only thing the next
 * turn is built on, so what it says - and what it leaves out - is exactly what the user needs to
 * be able to read before they type again.
 */
const BoundaryRow = memo(function BoundaryRow({ message }: { message: ChatMessage }) {
  const compacted = message.boundary?.kind === 'compact';
  const automatic = compacted && message.boundary?.automatic === true;

  return (
    <Stack
      spacing={1}
      data-testid="chat-boundary"
      data-boundary-kind={message.boundary?.kind}
      data-boundary-automatic={automatic ? 'true' : undefined}
    >
      <Stack direction="row" spacing={1} alignItems="center">
        <Box sx={{ flex: 1, borderTop: '1px solid', borderColor: 'divider' }} />
        <Typography level="body-xs" textColor="text.tertiary" noWrap>
          {automatic
            ? 'Compacted automatically at the context limit - the model reads the summary below'
            : compacted
              ? 'Compacted - the model reads the summary below, not what is above'
              : 'Cleared - the model reads nothing above this line'}
        </Typography>
        <Box sx={{ flex: 1, borderTop: '1px solid', borderColor: 'divider' }} />
      </Stack>

      {compacted && message.content && (
        <Sheet variant="soft" color="neutral" sx={{ px: 2, py: 1.25, borderRadius: 'md' }}>
          <Typography level="body-xs" textColor="text.tertiary" sx={{ fontWeight: 'lg', mb: 0.5 }}>
            Summary of the conversation so far
          </Typography>
          <Box data-testid="chat-boundary-summary" data-find-scope={messageScope(message.id)}>
            <ReplyMarkdown text={message.content} />
          </Box>
        </Sheet>
      )}
    </Stack>
  );
});

/**
 * What came before the boundary, behind a disclosure.
 *
 * Collapsed by DEFAULT and kept whole: the point of both commands is that the conversation stops
 * being in front of the model, not that it stops being the user's record of their own work.
 * Mounted only when opened, so a thousand-message history costs nothing to walk past - and
 * windowed once it is, so opening it costs one window rather than the whole history.
 */
function EarlierMessages({ count, children }: { count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  // `count` is the boundary's index, so the messages folded here are exactly those before it.
  useRevealFindTarget(
    target => target.messageIndex < count,
    () => setOpen(true)
  );

  return (
    <Box
      component="details"
      open={open}
      onToggle={event => setOpen(event.currentTarget.open)}
      data-testid="chat-earlier-messages"
    >
      <Stack
        component="summary"
        direction="row"
        spacing={0.75}
        alignItems="center"
        sx={{
          cursor: 'pointer',
          listStyle: 'none',
          py: 0.25,
          color: 'text.tertiary',
          '&::-webkit-details-marker': { display: 'none' },
          '&:hover': { color: 'text.secondary' },
        }}
        data-testid="chat-earlier-messages-summary"
      >
        <Typography level="body-xs" textColor="inherit" noWrap>
          {open ? 'Hide' : 'Show'} the {count} earlier {count === 1 ? 'message' : 'messages'}
        </Typography>
        <Box sx={{ display: 'flex', opacity: 0.6 }}>
          <ChevronIcon open={open} />
        </Box>
      </Stack>
      {open && <Box sx={{ pt: 2, ...turnGridSx }}>{children}</Box>}
    </Box>
  );
}

const PIN_THRESHOLD_PX = 48;

/** Find matches in amber, the current one in the primary colour (see findHighlight). */
const findHighlightSx = {
  [`& *::highlight(${FIND_HIGHLIGHT})`]: { backgroundColor: 'var(--joy-palette-warning-softActiveBg)' },
  [`& *::highlight(${FIND_CURRENT_HIGHLIGHT})`]: {
    backgroundColor: 'var(--joy-palette-primary-solidBg)',
    color: 'var(--joy-palette-primary-solidColor)',
  },
};

/**
 * The prompts the last message is waiting on, as one comparable value; empty when there are none.
 * JSON rather than a joined string, so no character an approval id might hold can make two sets
 * of prompts compare equal.
 */
export function awaitingApprovalKey(message: ChatMessage | undefined): string {
  const ids = (message?.toolCalls ?? [])
    .filter(call => call.status === 'awaiting-approval' && call.approvalId)
    .map(call => call.approvalId);
  return ids.length > 0 ? JSON.stringify(ids) : '';
}

/**
 * How far above the viewport the next window starts mounting, so older turns are in place before
 * a reader scrolling up reaches them rather than as they arrive.
 */
const REVEAL_MARGIN_PX = 1500;

/** `end` is where the list the turn is drawn in ends, for a rail that runs on past its reply. */
type RenderTurn = (message: ChatMessage, index: number, skipRounds: number, end: number) => ReactNode;

/** The messages MessageThread's turn() draws as an AssistantTurn; must stay in step with it. */
function isReplyTurn(message: ChatMessage): boolean {
  return !message.boundary && !message.automatic && !message.relay && !message.system && message.role !== 'user';
}

/**
 * How many grid rows the rail of the reply at `index` runs down: its own, and the one group of
 * turns after it in the same list, if any come before the next reply. See turnGridSx.
 */
export function railRows(
  messages: readonly ChatMessage[],
  index: number,
  end: number,
  drawn: (index: number) => boolean = () => true
): number {
  // Skips what turn() draws nothing for (a notice folded into a card drawn elsewhere), so the rail never claims a row no group fills.
  let next = index + 1;
  while (next < end && !drawn(next)) next += 1;
  const after = messages[next];
  return next < end && after && !isReplyTurn(after) ? 2 : 1;
}

/** The turns between two replies, one grid item so that their gap is theirs and not the rows'. */
function TurnGroup({ children }: { children: ReactNode }) {
  return (
    <Stack spacing={3} sx={{ minWidth: 0 }} data-testid="chat-turn-group">
      {children}
    </Stack>
  );
}

/** Keyed by the reply the run follows, so a group keeps its turns' state as the window grows over it or a turn joins it. */
function groupKey(messages: readonly ChatMessage[], index: number): string {
  let at = index - 1;
  while (at >= 0 && !isReplyTurn(messages[at]!)) at--;
  return `group-${at >= 0 ? messages[at]!.id : 'start'}`;
}

/**
 * messages[from..to), drawn from the end: the last WINDOW_STEP rounds on mount, and another
 * step each time the reader nears the top of what is drawn. Opening a conversation therefore
 * costs about the same whatever its length; older turns are paid for only if someone scrolls to
 * them.
 *
 * Each step keeps the reader where they were by holding their distance from the BOTTOM: what
 * mounts goes in above them, and nothing below it moves. Done by hand rather than left to the
 * browser's scroll anchoring, which does nothing for a reader already at the very top.
 *
 * `above` is drawn only once the window reaches `from`, so nothing is shown next to turns that
 * are not actually its neighbours.
 *
 * Without IntersectionObserver (a test DOM) nothing could ever grow the window, so it starts whole.
 */
function WindowedTurns({
  messages,
  from,
  to,
  host,
  turn,
  leadOf,
  above,
}: {
  messages: ChatMessage[];
  from: number;
  to: number;
  host: RefObject<HTMLDivElement | null>;
  turn: RenderTurn;
  /** Drawn at the end of the turns before a reply (a reply is a grid item of its own, so not inside it). */
  leadOf?: (message: ChatMessage) => ReactNode;
  above?: ReactNode;
}) {
  const [held, setHeld] = useState<ThreadWindow>(() =>
    typeof IntersectionObserver === 'undefined'
      ? { start: from, skip: 0 }
      : initialWindow(messages, from, to, WINDOW_STEP)
  );
  const { start, skip } = clampWindow(held, from, to);
  const complete = start === from && skip === 0;
  const sentinel = useRef<HTMLDivElement>(null);
  const keptFromBottom = useRef<number | null>(null);
  const latest = useRef(messages);
  latest.current = messages;

  // A match above the window grows it to that message whole, rather than a step at a time.
  useRevealFindTarget(
    target => target.messageIndex >= from && target.messageIndex < to,
    target =>
      setHeld(current => {
        const drawn = clampWindow(current, from, to);
        const outside = target.messageIndex < drawn.start || (target.messageIndex === drawn.start && drawn.skip > 0);
        return outside ? { start: target.messageIndex, skip: 0 } : current;
      })
  );

  // Re-subscribed after every step: a fresh observer reports the sentinel's state at once, so a
  // step that did not fill the margin is followed by the next without waiting for a scroll.
  useEffect(() => {
    const target = sentinel.current;
    const root = host.current;
    if (complete || !target || !root || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        keptFromBottom.current = root.scrollHeight - root.scrollTop;
        setHeld(current => extendWindow(latest.current, from, clampWindow(current, from, to), WINDOW_STEP));
      },
      { root, rootMargin: `${REVEAL_MARGIN_PX}px 0px 0px 0px` }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [start, skip, complete, from, to, host]);

  // Every commit, not only on a window change: the distance is spent by the commit that follows
  // its measurement, so it can never be applied later against a scroll it was not taken from.
  useLayoutEffect(() => {
    const root = host.current;
    const kept = keptFromBottom.current;
    if (!root || kept === null) return;
    keptFromBottom.current = null;
    root.scrollTop = root.scrollHeight - kept;
  });

  const items: ReactNode[] = [];
  let run: ReactNode[] = [];
  let runKey = '';
  const closeRun = () => {
    if (run.length > 0) items.push(<TurnGroup key={runKey}>{run}</TurnGroup>);
    run = [];
  };
  for (let index = start; index < to; index++) {
    const message = messages[index]!;
    const node = turn(message, index, index === start ? skip : 0, to);
    if (node === null) continue;
    if (isReplyTurn(message)) {
      const lead = leadOf?.(message);
      if (lead) {
        if (run.length === 0) runKey = groupKey(messages, index);
        run.push(lead);
      }
      closeRun();
      items.push(node);
    } else {
      if (run.length === 0) runKey = groupKey(messages, index);
      run.push(node);
    }
  }
  closeRun();

  return (
    <>
      {complete ? above : <div ref={sentinel} data-testid="chat-thread-older-sentinel" />}
      {items}
    </>
  );
}

export function MessageThread({
  messages,
  sessionId,
  noSession,
  emptySession,
  sendError,
  streaming,
  onRespond,
  onMove,
  onContinue,
  status,
  footer,
  queuedMessages,
  onReplyToSelection,
  onSideChatFromSelection,
  statsRail = false,
  liveTurn = null,
  onEditMessage,
  onRegenerate,
  onExportReply,
  findable = false,
  childSessions,
  seedPrompt,
  compact = false,
  autoCompaction = null,
  onCompactStatusInView,
  scrollToLatest = 0,
  openFind = null,
  onFindConsumed,
  modelSwitches = null,
}: {
  messages: ChatMessage[];
  /** Needed to read attachment bytes back; they are stored per conversation. */
  sessionId: string | null;
  /**
   * What the pane shows when there is no session at all, as opposed to a session with nothing
   * said in it yet. The two used to share one line, so a window with nothing open invited the
   * user to "send a message" while the composer refused to take one.
   */
  noSession?: ReactNode;
  /** Replaces the ordinary invitation for an existing session whose transcript is still empty. */
  emptySession?: ReactNode;
  sendError?: string | null;
  /**
   * A reply is in flight for this conversation, however this window came to know it - so there
   * is nothing to resume, and the live line belongs at the foot of the last turn.
   */
  streaming: boolean;
  onRespond: RespondToApproval;
  /** Moves a command still running in the foreground into the background task panel. */
  onMove?: MoveCallToBackground;
  /** Ask a stopped reply to go on; absent, a stopped reply has no Continue. */
  onContinue?: () => void;
  /**
   * The live turn line, drawn at the foot of the reply in flight. Null when no turn is running,
   * which is the same condition `streaming` reports - so the two can never say different things.
   */
  status?: ReactNode;
  /**
   * Drawn after the last turn, in the reading column and inside the scroll - the background
   * task count. It belongs to the thread rather than to the composer: it is a running note on
   * what this conversation set going, so it reads as the last thing that happened in it.
   */
  footer?: ReactNode;
  /** Waiting to be sent; drawn after the footer, and keeps a queue-only session out of the empty state. */
  queuedMessages?: ReactNode;
  /** Quote text the user highlighted in one message into the composer. Both or neither. */
  onReplyToSelection?: (text: string) => void;
  /** Branch a side chat about text the user highlighted in one message. */
  onSideChatFromSelection?: (text: string) => void;
  /** Each reply's stats in a rail beside it: on, and wide enough. Off puts them in the hover footer. */
  statsRail?: boolean;
  /** The turn in flight, for the live figures on the reply it is writing. */
  liveTurn?: TurnProgress | null;
  /** Replace a sent prompt and drop the turns after it; absent, prompts have no Edit. */
  onEditMessage?: (messageId: string, text: string) => Promise<boolean>;
  /** Drop the last reply and run its prompt again; absent, there is no Regenerate. */
  onRegenerate?: () => void;
  /** Save a finished reply to a file; absent, replies have no Export. Keep it stable: AssistantTurn is memoized. */
  onExportReply?: (messageId: string) => void;
  /** Mod+F opens a find bar over this thread. Only one thread on screen should take it. */
  findable?: boolean;
  /** Live state of the sessions this one started, for their cards; without it a card goes by its latest notice. */
  childSessions?: ChildCardsLive;
  seedPrompt?: string;
  /** A narrow panel (the agent drawer): prompts fold their task preamble and clamp when long. */
  compact?: boolean;
  /** An automatic compaction: its live row in the turn line's slot, or its failure under the prompt. */
  autoCompaction?: AutoCompaction | null;
  /** Whether the compaction's live row is scrolled into view. Not called where nothing can tell. */
  onCompactStatusInView?: (inView: boolean) => void;
  /** Bumped to bring the foot of the thread into view and follow it again. */
  scrollToLatest?: number;
  /** Opens the find bar on `query` once the transcript has loaded; one request per `nonce`. */
  openFind?: { query: string; nonce: number } | null;
  /** Called once openFind has been applied, so the owner can drop it. */
  onFindConsumed?: () => void;
  /** Where the conversation changed model, each drawn as a divider (see modelSwitches). */
  modelSwitches?: ModelSwitches | null;
}) {
  const bottom = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = messages[messages.length - 1];
  const lastContent = (last?.content.length ?? 0) + (last?.toolCalls?.length ?? 0);
  const awaiting = awaitingApprovalKey(last);
  const empty = messages.length === 0 && !queuedMessages;
  // Only the LAST boundary divides the thread. Earlier ones fall inside the folded section and
  // draw their own divider there, which is what a conversation compacted twice should look like.
  const boundary = lastBoundaryIndex(messages);
  // By id: a queued prompt or a relayed message can land after the reply while it is still written.
  const liveReplyId = streaming ? (liveTurn?.messageId ?? last?.id) : undefined;
  const warnings = useMemo(() => editWarnings(messages), [messages]);
  const openingTask = useMemo(() => openingDelegatedTask(messages, seedPrompt), [messages, seedPrompt]);
  const regenerable = !streaming && onRegenerate ? regenerableReply(messages) : null;
  const budgetPaused = useMemo(() => budgetPausedReplyIndex(messages), [messages]);
  const regenerateWarns = useMemo(() => (regenerable ? turnsChangedThings([regenerable]) : false), [regenerable]);
  const childCards = useMemo(() => childCardLayout(messages, childSessions), [messages, childSessions]);
  const compactFailedAfter = useMemo(() => failureAnchor(autoCompaction, messages), [autoCompaction, messages]);
  // A host-stopped notice is stale once a later reply has finished: that turn ran after the host came back.
  const lastSettledReply = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (
        message.role === 'assistant' &&
        !message.system &&
        message.id !== liveReplyId &&
        message.stopReason !== HOST_STOPPED_STOP
      )
        return index;
    }
    return -1;
  }, [messages, liveReplyId]);
  const drawnAt = (index: number) => {
    const message = messages[index];
    return !message || !childCards.folded.has(message.id) || index === childCards.anchor;
  };
  const staleNotice = useCallback(
    (message: ChatMessage, index: number) =>
      !!message.hostStopped && !message.sideChatOf && !message.childReport && index < lastSettledReply,
    [lastSettledReply]
  );
  // A switch anchored on a row the thread does not draw (a notice folded into the child cards, a
  // stale host-stopped notice) moves down to the next row it does; on a reply, see switchLead.
  const switchesAt = useMemo(() => {
    const before = modelSwitches?.before;
    const drawn = new Map<string, ModelSwitch>();
    if (!before?.size) return drawn;
    let carried: ModelSwitch | undefined;
    messages.forEach((message, index) => {
      carried = before.get(message.id) ?? carried;
      const hidden =
        (childCards.folded.has(message.id) && index !== childCards.anchor) ||
        (message.system && staleNotice(message, index));
      if (carried && !hidden) {
        drawn.set(message.id, carried);
        carried = undefined;
      }
    });
    return drawn;
  }, [modelSwitches, messages, childCards, staleNotice]);
  const switchLead = (message: ChatMessage) => {
    const switched = switchesAt.get(message.id);
    return switched ? <ModelSwitchDivider key={`switch-${message.id}`} change={switched} /> : null;
  };
  const withSwitch = (id: string, node: ReactElement): ReactElement => {
    const switched = switchesAt.get(id);
    return switched ? (
      <Fragment key={node.key ?? id}>
        <ModelSwitchDivider change={switched} />
        {node}
      </Fragment>
    ) : (
      node
    );
  };
  // Through a ref so UserTurn's memo holds: the callback changes with every thread update.
  const editRef = useRef(onEditMessage);
  editRef.current = onEditMessage;
  const onEdit = useCallback(
    (messageId: string, text: string) => editRef.current?.(messageId, text) ?? Promise.resolve(false),
    []
  );

  // One function for both sides of the divider, taking each message's index in the WHOLE thread,
  // so a turn drawn inside the disclosure is the same turn with the same Continue and status
  // rules rather than a second rendering path that can drift from this one.
  const turn: RenderTurn = (message, index, skipRounds, end) => {
    if (message.boundary) return <BoundaryRow key={message.id} message={message} />;
    if (message.automatic) return withSwitch(message.id, <AutomaticTurn key={message.id} message={message} />);
    if (message.relay) return withSwitch(message.id, <RelayTurn key={message.id} message={message} />);
    if (childCards.folded.has(message.id)) {
      return index === childCards.anchor
        ? withSwitch(message.id, <ChildSessionCards key="child-session-cards" cards={childCards.cards} />)
        : null;
    }
    if (message.system) {
      return staleNotice(message, index)
        ? null
        : withSwitch(message.id, <SystemTurn key={message.id} message={message} />);
    }
    if (message.role === 'user') {
      // An optimistic prompt has no stored id yet for main to rewind to.
      const editWarning = message.id.startsWith(OPTIMISTIC_ID_PREFIX) ? undefined : warnings.get(message.id);
      // Always a fragment, so the prompt is not remounted when the failure row comes and goes.
      const switched = switchesAt.get(message.id);
      return (
        <Fragment key={message.id}>
          {switched && <ModelSwitchDivider change={switched} />}
          {message === openingTask ? (
            <DelegatedTaskCard message={message} />
          ) : (
            <UserTurn
              message={message}
              sessionId={sessionId}
              compact={compact}
              {...(onEditMessage && editWarning ? { editWarning, editDisabled: streaming, onEdit } : {})}
            />
          )}
          {autoCompaction?.status === 'failed' && compactFailedAfter === message.id && (
            <CompactFailedRow error={autoCompaction.error} />
          )}
        </Fragment>
      );
    }
    // One fragment whether or not the rail is drawn, so the reply keeps its state across the breakpoint.
    return (
      <Fragment key={message.id}>
        {statsRail && (
          <ReplyStatsRail
            message={message}
            {...(message.id === liveReplyId ? { turn: liveTurn } : {})}
            span={railRows(messages, index, end, drawnAt)}
          />
        )}
        <AssistantTurn
          message={message}
          onRespond={onRespond}
          {...(onMove ? { onMove } : {})}
          // Only the last turn, and only while nothing is running: resuming writes back
          // into its own message, so a Continue on an older one would edit history. A budget
          // pause is the exception: its raise row resumes the run, not this message.
          {...((index === messages.length - 1 || index === budgetPaused) && !streaming
            ? { onContinue, sessionId }
            : {})}
          {...(regenerable?.id === message.id && onRegenerate ? { onRegenerate, regenerateWarns } : {})}
          {...(onExportReply ? { onExportReply } : {})}
          {...(sessionId && !(index === messages.length - 1 && streaming) ? { allowHostsIn: sessionId } : {})}
          {...(index === messages.length - 1 && streaming ? { status, live: true } : {})}
          {...(skipRounds > 0 ? { skipRounds } : {})}
          {...(statsRail ? { rail: true } : {})}
        />
      </Fragment>
    );
  };

  // A reader who scrolled up to look at something stays there; one at the bottom follows.
  const onScroll = () => {
    const el = host.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_THRESHOLD_PX;
  };

  // Keyed on the growing last message too, so the view follows tokens as they stream in. Before
  // paint, so an opened conversation's first frame is already its latest turn.
  useLayoutEffect(() => {
    if (last?.role === 'user') pinned.current = true;
    if (pinned.current) bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, lastContent, empty]);

  useLayoutEffect(() => {
    if (scrollToLatest === 0) return;
    pinned.current = true;
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [scrollToLatest]);

  // A turn parked on a prompt shows nothing else until it is answered, so the prompt is brought
  // into view however far up the reader was. Its own key because a call turning into a prompt
  // changes neither the message count nor its length, which is all the effect above watches.
  useLayoutEffect(() => {
    if (!awaiting) return;
    pinned.current = true;
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [awaiting]);

  // Content that grows or a viewport that shrinks with no new text (a plan panel, a taller
  // composer) would otherwise leave the foot of the reply behind the composer.
  useEffect(() => {
    const el = host.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const follow = () => {
      if (pinned.current) bottom.current?.scrollIntoView({ block: 'end' });
    };
    const observer = new ResizeObserver(follow);
    observer.observe(el);
    if (column.current) observer.observe(column.current);
    return () => observer.disconnect();
  }, [empty]);

  const find = useThreadFind({
    messages,
    openingTask,
    host,
    enabled: findable && !empty,
    onReveal: () => {
      pinned.current = false;
    },
  });

  const consumedFind = useRef<number | null>(null);
  const hasMessages = messages.length > 0;
  const { openWith } = find;
  useEffect(() => {
    if (!openFind || !findable || !hasMessages || consumedFind.current === openFind.nonce) return;
    consumedFind.current = openFind.nonce;
    openWith(openFind.query);
    onFindConsumed?.();
  }, [openFind, findable, hasMessages, openWith, onFindConsumed]);

  const sendAlert = sendError && (
    <Alert size="sm" color="danger" variant="soft" role="alert" data-testid="chat-send-error">
      {sendError}
    </Alert>
  );

  if (empty) {
    return (
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          display: 'grid',
          placeItems: 'safe center',
          p: 3,
          ...scrollingColumnHostSx,
          ...(sendAlert && { gridTemplateRows: '1fr auto', rowGap: 2 }),
        }}
        data-testid="chat-thread-empty-host"
      >
        {sessionId && emptySession ? (
          emptySession
        ) : sessionId ? (
          <Typography level="body-sm" textColor="text.tertiary" data-testid="chat-thread-empty">
            Send a message to start this conversation.
          </Typography>
        ) : (
          noSession
        )}
        {sendAlert && (
          <Box sx={contentColumnSx} ref={bottom}>
            {sendAlert}
          </Box>
        )}
      </Box>
    );
  }

  return (
    // The find bar floats over the thread from this wrapper, so it stays put while the thread scrolls.
    <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
      <ThreadFindContext.Provider value={find.target}>
        {/* Scrolling on the outer box, the column on the inner one: reversing the two would put the
        scrollbar in the middle of the window rather than at the edge of the pane. */}
        <Box
          ref={host}
          onScroll={onScroll}
          sx={{ flex: 1, minHeight: 0, ...scrollingColumnHostSx, ...findHighlightSx }}
          data-testid="chat-thread"
        >
          <Box ref={column} sx={{ ...contentColumnSx, py: 3, ...turnGridSx }}>
            <WindowedTurns
              messages={messages}
              from={Math.max(boundary, 0)}
              to={messages.length}
              host={host}
              turn={turn}
              leadOf={switchLead}
              above={
                boundary > 0 && (
                  <EarlierMessages count={boundary}>
                    <WindowedTurns
                      messages={messages}
                      from={0}
                      to={boundary}
                      host={host}
                      turn={turn}
                      leadOf={switchLead}
                    />
                  </EarlierMessages>
                )
              }
            />
            {/* The turn line normally rides the reply, but the last message is not always that reply:
            a queued prompt or a relayed message can land after it while the turn still runs. */}
            {streaming && status && last && !(last.role === 'assistant' && !last.relay && !last.system) && (
              <Box>{status}</Box>
            )}
            {autoCompaction?.status === 'running' && (
              <CompactingRow startedAt={autoCompaction.startedAt} host={host} onInView={onCompactStatusInView} />
            )}
            {autoCompaction?.status === 'failed' && compactFailedAfter === null && (
              <CompactFailedRow error={autoCompaction.error} />
            )}
            <OrphanVideoJobs messages={messages} />
            {modelSwitches?.pending && <ModelSwitchDivider change={modelSwitches.pending} />}
            {footer}
            {queuedMessages}
            {sendAlert}
            {/* Stays the LAST child: the auto-scroll targets it, so anything below it would be
            scrolled past rather than brought into view. */}
            <div ref={bottom} />
          </Box>
          {onReplyToSelection && onSideChatFromSelection && (
            <SelectionActions container={host} onReply={onReplyToSelection} onSideChat={onSideChatFromSelection} />
          )}
        </Box>
      </ThreadFindContext.Provider>
      {find.open && <FindBar find={find} />}
    </Box>
  );
}
