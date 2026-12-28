import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import ButtonGroup from '@mui/joy/ButtonGroup';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Sheet from '@mui/joy/Sheet';
import Textarea from '@mui/joy/Textarea';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import { isStoppableState } from '@shared/agentState';
import type {
  ChatApprovalAnswer,
  ChatMessage,
  ChatQueueEvent,
  ChatQueuedMessage,
  ChatToolCall,
  SendMessageResult,
} from '@shared/chat';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import { hostChat } from '../../host/hostChat';
import { hostClient } from '../../host/HostClient';
import { sessionEvents } from '../../host/sessionEvents';
import { useHostSessionCapabilities } from '../../host/sessionCapabilities';
import { hostForSession, useSessionHost } from '../../host/sessionHost';
import { CaretDownIcon, CpuIcon, DisclosureIcon, PaperclipIcon } from '../icons';
import { AttachmentRow } from '../Attachments';
import { UploadChips } from '../UploadChips';
import { caretInCode, caretInFencedBlock, codeRanges } from '../composerMarkdown';
import {
  COMPOSER_BUTTON_LABELS,
  composerButtonAction,
  composerEscapeAction,
  composerMenuAction,
  type ComposerButtonAction,
} from '../composerInput';
import { insertSkill, matchSkills, skillQuery } from '../skillMenu';
import { SkillPicker } from '../SkillPicker';
import type { SkillsController } from '../useSkills';
import { useAttachmentDraft } from '../useAttachments';
import { ToolCallList } from '../ToolCallList';
import { MessageThread } from '../MessageThread';
import { QueuedMessageList } from '../QueuedMessageList';
import { SessionTurnStatus, type SessionWork } from '../SessionTurnStatus';
import { HeldRelayRow } from '../HeldRelayCard';
import { useHeldRelays } from '../useHeldRelays';
import { TaskDecisionPanel } from './TaskDecisionPanel';
import { markSessionViewed } from '../markSessionViewed';
import { activityLabel } from './activity';
import { AgentPrIndicator } from './AgentPrIndicator';
import { agentModelLabel, useModelNameResolver } from './agentModelLabel';
import { AgentStateChip } from './AgentStateChip';
import type { AgentActions } from './OrchestratorStage';
import type { AgentView } from './roster';
import type { AgentPersona } from '@shared/agentPersona';

const QUEUED_NOTE = 'Queued - it will send when this agent finishes its current step.';
const PIN_SLACK_PX = 48;
const REPLY_BUTTON_TEXT: Record<ComposerButtonAction, string> = { send: 'Send', stop: 'Stop', queue: 'Queue' };
const THREAD_SELECTOR = '[data-testid="chat-thread"]';

/**
 * Keeps the drawer's thread on its newest message on open and while the agent streams, until the reader
 * scrolls up. Moves the thread's own scrollTop, so the scene and the drawer around it never scroll.
 */
function usePinnedThread(container: RefObject<HTMLElement | null>, messages: ChatMessage[]) {
  const stuck = useRef(true);
  useLayoutEffect(() => {
    const thread = container.current?.querySelector<HTMLElement>(THREAD_SELECTOR);
    if (thread && stuck.current) thread.scrollTop = thread.scrollHeight;
  }, [container, messages]);
  const hasThread = messages.length > 0;
  useEffect(() => {
    const thread = container.current?.querySelector<HTMLElement>(THREAD_SELECTOR);
    if (!thread) return;
    const onScroll = () => {
      stuck.current = thread.scrollHeight - thread.scrollTop - thread.clientHeight < PIN_SLACK_PX;
    };
    thread.addEventListener('scroll', onScroll);
    // Markdown, code and images settle after the commit that brought them in.
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (stuck.current) thread.scrollTop = thread.scrollHeight;
          });
    observer?.observe(thread);
    if (thread.firstElementChild) observer?.observe(thread.firstElementChild);
    return () => {
      thread.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [container, hasThread]);
}

export interface AgentDetailsSkin {
  light: { background: string; border: string };
  dark: { background: string; border: string };
  /** The window's corner radius, for a scene whose own chrome is square. */
  radius?: string;
}

interface AgentPeekDrawerProps {
  agent: AgentView;
  persona: AgentPersona | undefined;
  onClose(): void;
  actions: AgentActions;
  skin?: AgentDetailsSkin;
  visible?: boolean;
  /** Opens the in-app PR details, as the views' badges do. */
  onOpenPr?(id: string): void;
  /** Drawn at the end of the title row: the stage's More menu (AgentDevMenu). */
  headerAction?: ReactNode;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong';
}

/**
 * The session's messages, refetched whenever `refreshKey` changes. getSession includes the reply in
 * flight, so a call parked at the approval gate is in here with its `approvalId`.
 * `viewed` marks the session read; `enabled` false skips the fetch. `noteSending` reports a send going
 * out and settling, so `work` covers the wait before its turn starts.
 */
export function useSessionMessages(
  agentId: string,
  refreshKey: string,
  viewed = false,
  enabled = true
): {
  messages: ChatMessage[];
  loadError: string | null;
  inFlight: boolean;
  work: SessionWork | null;
  noteSending(sending: boolean): void;
} {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [running, setRunning] = useState<SessionWork | null>(null);
  const [sendingSince, setSendingSince] = useState<number | null>(null);
  const [compactingSince, setCompactingSince] = useState<number | null>(null);
  const sendSettled = useRef(false);
  const loadNow = useRef<() => void>(() => undefined);
  const currentAgent = useRef(agentId);
  useLayoutEffect(() => {
    currentAgent.current = agentId;
    sendSettled.current = false;
    setRunning(null);
    setSendingSince(null);
    setCompactingSince(null);
  }, [agentId]);
  const noteSending = useCallback(
    (sending: boolean) => {
      if (currentAgent.current !== agentId) return;
      sendSettled.current = !sending;
      if (sending) setSendingSince(Date.now());
      else loadNow.current();
    },
    [agentId]
  );
  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    let loading = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (stale) return;
      if (loading) {
        dirty = true;
        return;
      }
      loading = true;
      dirty = false;
      // Only a read begun after the send settled can show the turn that takes over from it.
      const endsSend = sendSettled.current;
      try {
        const session = await hostChat.getSession(agentId, false);
        if (!stale) {
          setLoadError(null);
          setMessages(session ? session.messages : []);
          const live = session?.replyInFlight;
          const preparing = session?.preparingWorkspace;
          setRunning(live ? { kind: 'turn', ...live } : preparing ? { kind: 'preparing', progress: preparing } : null);
        }
      } catch (error: unknown) {
        if (!stale) setLoadError(errorText(error));
      } finally {
        loading = false;
        if (endsSend && sendSettled.current && !stale) setSendingSince(null);
        if (dirty && !stale) schedule();
      }
    };
    const schedule = () => {
      if (timer !== undefined || stale) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, 200);
    };
    const hostId = hostForSession(agentId);
    const unsubscribe = sessionEvents.subscribe(
      { hostId, sessionId: agentId },
      {
        event: event => {
          // A message released from the queue can compact first, before there is a turn to read.
          if (event.type === 'auto-compact') setCompactingSince(event.running ? Date.now() : null);
          schedule();
        },
        resync: () => {
          setCompactingSince(null);
          schedule();
        },
      }
    );
    const unsubscribeQueue = hostClient.onNotification('session/queueChanged', ({ event }, from) => {
      if (from === hostId && event.sessionId === agentId) schedule();
    });
    loadNow.current = () => void load();
    void load();
    return () => {
      stale = true;
      clearTimeout(timer);
      unsubscribe();
      unsubscribeQueue();
    };
  }, [agentId, refreshKey, enabled]);
  useEffect(() => {
    if (!viewed) return;
    const acknowledge = () => markSessionViewed(agentId);
    acknowledge();
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      window.removeEventListener('focus', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
  }, [agentId, viewed, messages, refreshKey]);
  let work = running;
  if (!work && compactingSince !== null) work = { kind: 'compacting', since: compactingSince };
  if (!work && sendingSince !== null) work = { kind: 'sending', since: sendingSince };
  return { messages, loadError, inFlight: running?.kind === 'turn', work, noteSending };
}

/**
 * What changes when this agent may have a new message or request. The status push flips the state
 * when the first request parks and when the last settles; while it stays 'needs-you', a further
 * request shows up only as a new activity, which the roster already folds from the stream.
 */
export function refreshKeyOf(agent: AgentView): string {
  const waitingOn = agent.state === 'needs-you' && agent.activity ? activityLabel(agent.activity) : '';
  return [agent.updatedAt, agent.state, waitingOn].join('\n');
}

/**
 * The agent's requests parked at the approval gate, drawn with the thread's own cards and answered
 * through the same `respondToApproval` call. An answered card goes at once rather than waiting for
 * the status push, so a second click can never answer it twice.
 */
export function PendingRequests({
  sessionId,
  calls,
  onAnswered,
}: {
  /** The session the calls belong to. */
  sessionId: string;
  calls: ChatToolCall[];
  onAnswered?(answer: ChatApprovalAnswer): void;
}) {
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const open = calls.filter(call => call.approvalId && !answered.has(call.approvalId));

  const respond = (approvalId: string, answer: ChatApprovalAnswer) => {
    setError(null);
    setAnswered(current => new Set(current).add(approvalId));
    hostChat.respondToApproval(sessionId, approvalId, answer).then(
      () => onAnswered?.(answer),
      (caught: unknown) => {
        setAnswered(current => {
          const next = new Set(current);
          next.delete(approvalId);
          return next;
        });
        setError(errorText(caught));
      }
    );
  };

  if (open.length === 0 && !error) return null;
  return (
    <Box data-testid="orchestrator-peek-pending">
      {error && (
        <Typography level="body-xs" color="danger" data-testid="orchestrator-peek-pending-error">
          {error}
        </Typography>
      )}
      <ToolCallList calls={open} onRespond={respond} />
    </Box>
  );
}

export function ReplyBox({
  agentId,
  hostId,
  canAttach,
  actionButton,
  onSent,
  onSendingChange,
  renderHistory,
  canSendQueuedNow = false,
  stopTurn,
  skills,
}: {
  agentId: string;
  hostId: string;
  canAttach: boolean;
  actionButton?: ReactNode;
  onSent(): void;
  /** True as a send goes out, false once it was accepted or refused. */
  onSendingChange?(sending: boolean): void;
  renderHistory?: (queuedMessages: ReactNode) => ReactNode;
  canSendQueuedNow?: boolean;
  /** Lets Send become Stop while a turn runs. Escape stops it too, unless `escape` is false. */
  stopTurn?: { streaming: boolean; stop(): void; escape?: boolean };
  /** Opts in to the `/` skill picker; without it `/` is an ordinary character. */
  skills?: SkillsController;
}) {
  const draft = useAttachmentDraft(agentId, hostId);
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const pendingCaret = useRef<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queue, setQueue] = useState<readonly ChatQueuedMessage[]>([]);
  const showQueueInHistory = renderHistory !== undefined;
  const [sending, setSending] = useState(false);
  // A ref as well as state: two keystrokes can land before React re-renders with `sending` set.
  const sendingRef = useRef(false);

  // This session's queued ids as of the latest change; `version` counts changes so a send can tell
  // whether any arrived while it was in flight.
  const latestQueue = useRef<{ version: number; ids: ReadonlySet<string> }>({ version: 0, ids: new Set() });
  const queuedId = useRef<string | null>(null);
  const earlyReturns = useRef(new Map<string, NonNullable<ChatQueueEvent['returned']>>());
  const restore = draft.restore;
  const restoreQueued = useCallback(
    (id: string, returned: NonNullable<ChatQueueEvent['returned']>) => {
      const message = returned.messages.find(entry => entry.id === id);
      if (!message) return;
      if (message.attachments?.length) restore(message.attachments);
      setText(current => [message.text, current].filter(Boolean).join('\n\n'));
      if (returned.detail) setError(returned.detail);
    },
    [restore]
  );

  // Subscribed for the box's whole life, not just while a note shows: main can announce the enqueue
  // and the flush before `sendMessage` resolves, and a listener added after that would never hear it.
  useEffect(() => {
    let active = true;
    const unsubscribe = hostClient.onNotification('session/queueChanged', ({ event }, from) => {
      if (from !== hostId || event.sessionId !== agentId) return;
      const ids = new Set(event.queued.map(message => message.id));
      latestQueue.current = { version: latestQueue.current.version + 1, ids };
      if (event.returned && sendingRef.current) {
        for (const message of event.returned.messages) earlyReturns.current.set(message.id, event.returned);
      }
      const id = queuedId.current;
      if (!showQueueInHistory && event.returned && !sendingRef.current) {
        // The host hands back the whole batch, which may include drafts queued before this box
        // mounted or a return that lands before the first queue read resolves. Reversed so the
        // restored text keeps its original order.
        const { returned } = event;
        for (const message of [...returned.messages].reverse()) {
          if (!ids.has(message.id)) restoreQueued(message.id, returned);
        }
        if (id && !ids.has(id)) queuedId.current = null;
      } else if (id && !ids.has(id)) {
        queuedId.current = null;
        if (event.returned && !sendingRef.current) restoreQueued(id, event.returned);
      }
      setQueue(event.queued);
    });
    void hostChat.getQueuedMessages(agentId).then(
      messages => {
        if (!active || latestQueue.current.version !== 0 || sendingRef.current) return;
        setQueue(messages);
        // A box mounted over an existing queue (Direct reopened mid-turn) must still own the newest
        // entry, or a Stop that hands it back would be dropped.
        const newest = messages.at(-1);
        if (!showQueueInHistory && newest && !queuedId.current) queuedId.current = newest.id;
      },
      () => undefined
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [agentId, hostId, restoreQueued, showQueueInHistory]);

  const hasContent = text.trim().length > 0 || draft.attachments.length > 0;
  const canSend = hasContent && !draft.busy && !sending;
  // A file still uploading is a reply being written, so it must not turn the button into Stop.
  const buttonAction = composerButtonAction({
    streaming: stopTurn?.streaming ?? false,
    hasContent: hasContent || draft.busy || sending,
  });
  const escapeStops = stopTurn?.escape !== false;
  const send = async () => {
    if (!canSend || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    onSendingChange?.(true);
    setError(null);
    const versionBefore = latestQueue.current.version;
    const previousQueueId = queuedId.current;
    let acceptedQueueId: string | null = null;
    try {
      const result = await hostChat.sendMessage({
        sessionId: agentId,
        text: text.trim(),
        typedText: text.trim(),
        ...(draft.attachments.length > 0 && { attachments: draft.attachments }),
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setText('');
      draft.clear();
      onSent();
      const seen = latestQueue.current;
      if (result.queued) {
        const { message } = result;
        acceptedQueueId = message.id;
        if (seen.version === versionBefore) {
          queuedId.current = message.id;
          latestQueue.current = { version: seen.version + 1, ids: new Set([...seen.ids, message.id]) };
          setQueue(current => [...current.filter(item => item.id !== message.id), message]);
        } else if (seen.ids.has(message.id)) {
          queuedId.current = message.id;
        }
      }
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      const restored = new Set<string>();
      if (!showQueueInHistory) {
        // Direct restores the whole batch a return carried while Send was pending, once, in order.
        for (const returned of new Set(earlyReturns.current.values())) {
          for (const message of [...returned.messages].reverse()) {
            if (restored.has(message.id) || latestQueue.current.ids.has(message.id)) continue;
            restored.add(message.id);
            restoreQueued(message.id, returned);
          }
        }
      }
      for (const id of new Set([previousQueueId, acceptedQueueId])) {
        if (!id || restored.has(id)) continue;
        const returned = earlyReturns.current.get(id);
        if (returned) restoreQueued(id, returned);
      }
      earlyReturns.current.clear();
      sendingRef.current = false;
      setSending(false);
      onSendingChange?.(false);
    }
  };

  const settleQueued = async (action: 'cancelQueuedMessage' | 'sendQueuedMessageNow', id: string) => {
    try {
      await hostChat[action](agentId, id);
      const { version, ids } = latestQueue.current;
      latestQueue.current = { version: version + 1, ids: new Set([...ids].filter(queued => queued !== id)) };
      setQueue(current => current.filter(message => message.id !== id));
    } catch (caught) {
      setError(errorText(caught));
    }
  };

  const code = useMemo(() => codeRanges(text), [text]);
  const inCode = caretInCode(text, caret, code, caretInFencedBlock(text, caret));
  const token = skills && !inCode ? skillQuery(text, caret) : null;
  const query = token?.query ?? null;
  const wholeDraft = token?.wholeDraft;
  const matches = useMemo(
    () => (skills && query !== null ? matchSkills(skills.skills, query, !wholeDraft) : []),
    [skills, query, wholeDraft]
  );
  const pickerOpen = query !== null && dismissed !== text;
  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const justOpened = useRef(false);
  useEffect(() => {
    if (!pickerOpen) {
      justOpened.current = false;
      return;
    }
    if (justOpened.current) return;
    justOpened.current = true;
    void skills?.refresh();
  }, [pickerOpen, skills]);

  useLayoutEffect(() => {
    const at = pendingCaret.current;
    const el = textareaRef.current;
    if (at === null || !el) return;
    pendingCaret.current = null;
    el.setSelectionRange(at, at);
  }, [text]);

  const pickSkill = (name: string) => {
    if (!token) return;
    const next = insertSkill(text, token, name);
    pendingCaret.current = next.caret;
    setText(next.text);
    setCaret(next.caret);
    setDismissed(null);
    textareaRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      const escape = composerEscapeAction({ pickerOpen, streaming: escapeStops && (stopTurn?.streaming ?? false) });
      if (escape === 'dismiss-picker') {
        event.preventDefault();
        setDismissed(text);
      } else if (escape === 'stop' && stopTurn) {
        event.preventDefault();
        stopTurn.stop();
      }
      return;
    }
    const menu = composerMenuAction(event.key, event.shiftKey, { open: pickerOpen, count: matches.length });
    if (menu !== 'default') {
      event.preventDefault();
      if (menu === 'next') setActiveIndex(current => (current + 1) % matches.length);
      else if (menu === 'previous') setActiveIndex(current => (current - 1 + matches.length) % matches.length);
      else {
        const skill = matches[Math.min(activeIndex, matches.length - 1)];
        if (skill) pickSkill(skill.name);
      }
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    void send();
  };

  const queued = showQueueInHistory ? null : queue.find(message => message.id === queuedId.current);
  const composer = (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, position: 'relative' }}>
      {skills && pickerOpen && (
        <Box sx={{ position: 'absolute', bottom: '100%', insetInline: 0, zIndex: 'popup', mb: 0.5 }}>
          <SkillPicker
            skills={matches}
            installedCount={skills.skills.length}
            query={query ?? ''}
            activeIndex={activeIndex}
            untrustedProject={skills.untrustedProject}
            skillsUnavailable={skills.unavailable}
            onPick={skill => pickSkill(skill.name)}
            onTrustProject={() => void skills.trustProject()}
          />
        </Box>
      )}
      {(draft.attachments.length > 0 || draft.uploads.length > 0 || draft.failed.length > 0) && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, maxHeight: 112, overflowY: 'auto' }}>
          <AttachmentRow
            sessionId={agentId}
            attachments={draft.attachments}
            onRemove={sending ? undefined : draft.remove}
          />
          <UploadChips
            uploads={draft.uploads}
            failed={draft.failed}
            onCancel={draft.cancel}
            onRetry={key => {
              if (!sendingRef.current) void draft.retry(key);
            }}
            onDismiss={draft.dismissFailed}
          />
        </Box>
      )}
      {draft.rejected.length > 0 && (
        <Box role="alert" sx={{ maxHeight: 80, overflowY: 'auto' }}>
          {draft.rejected.map(({ name, reason }) => (
            <Typography key={JSON.stringify([name, reason])} level="body-xs" color="danger">
              {name}: {reason}
            </Typography>
          ))}
        </Box>
      )}
      <Textarea
        minRows={1}
        maxRows={6}
        placeholder="Reply to this agent"
        value={text}
        onChange={event => {
          setText(event.target.value);
          setCaret(event.target.selectionStart);
        }}
        onKeyDown={onKeyDown}
        slotProps={{
          textarea: {
            'data-testid': 'orchestrator-peek-reply-input',
            ref: textareaRef,
            onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) => setCaret(event.currentTarget.selectionStart),
          },
        }}
      />
      {error && (
        <Typography level="body-xs" color="danger" data-testid="orchestrator-peek-error">
          {error}
        </Typography>
      )}
      {queued && (
        <Box data-testid="orchestrator-peek-queued-note" sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          <Typography level="body-xs">{QUEUED_NOTE}</Typography>
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              data-testid="orchestrator-peek-queued-cancel-btn"
              onClick={() => void settleQueued('cancelQueuedMessage', queued.id)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              data-testid="orchestrator-peek-queued-send-now-btn"
              onClick={() => void settleQueued('sendQueuedMessageNow', queued.id)}
            >
              Send now
            </Button>
          </Box>
        </Box>
      )}
      <Box
        data-testid="orchestrator-peek-action-row"
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
      >
        {actionButton}
        {canAttach && (
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Attach a file"
            title="Attach a file"
            disabled={draft.busy || sending}
            data-testid="orchestrator-peek-attach-btn"
            onClick={() => void draft.pick()}
            sx={{ ml: 'auto' }}
          >
            <PaperclipIcon />
          </IconButton>
        )}
        <Tooltip
          title={
            buttonAction === 'stop' && escapeStops ? 'Stop generating (Esc)' : COMPOSER_BUTTON_LABELS[buttonAction]
          }
          size="sm"
          variant="soft"
          placement="top"
        >
          {/* A disabled button gets no pointer events, so the wrapper carries the hover. */}
          <Box component="span" sx={{ display: 'inline-flex', ...(!canAttach && { ml: 'auto' }) }}>
            <Button
              size="sm"
              variant={buttonAction === 'stop' ? 'soft' : 'solid'}
              color={buttonAction === 'stop' ? 'neutral' : 'primary'}
              disabled={buttonAction !== 'stop' && !canSend}
              aria-label={COMPOSER_BUTTON_LABELS[buttonAction]}
              data-composer-action={buttonAction}
              data-testid="orchestrator-peek-send-btn"
              onClick={event => {
                if (buttonAction !== 'stop') void send();
                // The second click of a double-click on Queue lands here once the draft clears.
                else if (event.detail < 2) stopTurn?.stop();
              }}
              sx={{ minWidth: '4.5rem' }}
            >
              {REPLY_BUTTON_TEXT[buttonAction]}
            </Button>
          </Box>
        </Tooltip>
      </Box>
    </Box>
  );

  if (!renderHistory) return composer;

  return (
    <>
      {renderHistory(
        queue.length > 0 ? (
          <QueuedMessageList
            messages={queue}
            canSendNow={canSendQueuedNow}
            onCancel={id => void settleQueued('cancelQueuedMessage', id)}
            onSendNow={id => void settleQueued('sendQueuedMessageNow', id)}
          />
        ) : null
      )}
      {composer}
    </>
  );
}

export function AgentPeekDrawer({
  agent,
  onClose,
  actions,
  skin,
  visible = true,
  onOpenPr,
  headerAction,
}: AgentPeekDrawerProps) {
  const mode = useTheme().palette.mode;
  const modelLabel = agentModelLabel(agent, useModelNameResolver());
  const palette = skin?.[mode];
  const [actionsOpen, setActionsOpen] = useState(false);
  const [taskControlsState, setTaskControlsState] = useState<'unopened' | 'open' | 'closed'>('unopened');
  const taskControlsId = useId();
  const hostId = useSessionHost(agent.id);
  const capabilities = useHostSessionCapabilities(hostId);
  useEffect(() => {
    setTaskControlsState('unopened');
  }, [agent.id]);
  useEffect(() => {
    if (!visible) setActionsOpen(false);
  }, [visible]);
  const [revision, setRevision] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const { messages, loadError, inFlight, work, noteSending } = useSessionMessages(
    agent.id,
    `${refreshKeyOf(agent)}\n${revision}`,
    visible
  );
  const refresh = () => setRevision(value => value + 1);
  const canStop = isStoppableState(agent.state);
  const turnRunning = inFlight || agent.state === 'working';
  const turnStatus = <SessionTurnStatus key={agent.id} sessionId={agent.id} messages={messages} work={work} />;
  const heldRelays = useHeldRelays(visible ? agent.id : null);
  const conversationRef = useRef<HTMLDivElement>(null);
  usePinnedThread(conversationRef, messages);

  // Continue and Retry are also on the Needs-you strip; main refuses the second click as `busy`.
  const rerun = (start: (sessionId: string) => Promise<SendMessageResult>) => {
    setActionError(null);
    void start(agent.id).then(
      result => {
        if (!result.ok && !result.busy) setActionError(result.error);
        refresh();
      },
      error => setActionError(errorText(error))
    );
  };

  const drawerRef = useRef<HTMLDivElement>(null);
  // Focus moves in on open and back to the opener on close; a drawer swapped to another agent keeps its place.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawerRef.current?.focus();
    return () => {
      if (
        opener?.isConnected &&
        (document.activeElement === document.body || drawerRef.current?.contains(document.activeElement))
      )
        opener.focus();
    };
  }, []);

  const taskOpen = taskControlsState === 'open';

  return (
    <Box
      ref={drawerRef}
      role="region"
      aria-label={`Agent details: ${agent.title}`}
      tabIndex={-1}
      data-testid="orchestrator-peek-drawer"
      data-agent-details-panel
      sx={{
        outline: 'none',
        width: 320,
        maxWidth: '100%',
        height: 'min(680px, 100cqh - 24px)',
        maxHeight: '100%',
        minHeight: 0,
        boxSizing: 'border-box',
        pointerEvents: 'auto',
        flexShrink: 0,
        overflowY: 'hidden',
        overflowX: 'hidden',
        // Unbroken worktree paths in agent messages would otherwise widen the drawer.
        overflowWrap: 'anywhere',
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        p: 1.25,
        border: '1px solid',
        borderRadius: skin?.radius ?? 'md',
        borderColor: palette?.border ?? 'divider',
        bgcolor: palette?.background ?? 'background.surface',
        boxShadow: 'md',
        '& > *': { flexShrink: 0 },
      }}
    >
      <Box
        data-testid="orchestrator-peek-header"
        sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
          <Typography
            level="title-sm"
            noWrap
            title={agent.title}
            data-testid="orchestrator-peek-title"
            sx={{ flex: 1, minWidth: 0 }}
          >
            {agent.title}
          </Typography>
          {headerAction}
        </Box>
        <Box
          data-testid="orchestrator-peek-status-row"
          sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0 }}
        >
          <AgentPrIndicator
            agentId={agent.id}
            pr={agent.pr}
            onOpen={onOpenPr && (() => onOpenPr(agent.id))}
            testId="orchestrator-peek-pr"
          />
          <AgentStateChip
            state={agent.state}
            preparing={agent.preparing !== undefined}
            deciding={agent.decision !== undefined}
            backgroundJobs={agent.background?.running}
          />
          {modelLabel && (
            <Typography
              level="body-xs"
              textColor="text.tertiary"
              title={modelLabel}
              startDecorator={<CpuIcon size={12} />}
              data-testid="orchestrator-peek-model"
              sx={{ minWidth: 0 }}
            >
              {modelLabel}
            </Typography>
          )}
          {agent.workerTask && capabilities.sessionActions && (
            <Button
              size="sm"
              variant={taskOpen ? 'soft' : 'outlined'}
              color={taskOpen ? 'primary' : 'neutral'}
              aria-expanded={taskOpen}
              aria-controls={taskControlsId}
              data-testid="orchestrator-peek-task-toggle"
              data-open={taskOpen ? 'true' : 'false'}
              endDecorator={<DisclosureIcon open={taskOpen} />}
              onClick={() => setTaskControlsState(current => (current === 'open' ? 'closed' : 'open'))}
              sx={{
                minHeight: 0,
                py: 0.25,
                px: 1,
                fontSize: 'xs',
                borderRadius: 'sm',
                flexShrink: 0,
                '--Button-gap': '4px',
                '&:focus:not(:focus-visible)': { outline: 'none' },
              }}
            >
              Review task
            </Button>
          )}
        </Box>
      </Box>

      {(loadError || actionError) && (
        <Typography level="body-xs" color="danger" data-testid="orchestrator-peek-load-error">
          {loadError || actionError}
        </Typography>
      )}
      {agent.workerTask && capabilities.sessionActions && (
        // display:none while closed so the drawer's flex gap leaves no empty slot.
        <Sheet
          id={taskControlsId}
          hidden={!taskOpen}
          variant="soft"
          data-testid="orchestrator-peek-task-controls"
          sx={{
            display: taskOpen ? 'flex' : 'none',
            flexDirection: 'column',
            flex: '0 1 auto !important',
            minHeight: 0,
            maxHeight: '40%',
            border: '1px solid',
            borderColor: 'divider',
            borderRadius: 'sm',
            overflow: 'hidden',
          }}
        >
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 1,
              pl: 1,
              pr: 0.5,
              py: 0.25,
              borderBottom: '1px solid',
              borderColor: 'divider',
              flexShrink: 0,
            }}
          >
            <Typography level="title-sm" sx={{ flex: 1, minWidth: 0 }}>
              Task review
            </Typography>
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Collapse task review"
              data-testid="orchestrator-peek-task-collapse"
              onClick={() => setTaskControlsState('closed')}
            >
              <DisclosureIcon open />
            </IconButton>
          </Box>
          <Box sx={{ minHeight: 0, overflowY: 'auto', p: 1 }}>
            {taskControlsState !== 'unopened' && <TaskDecisionPanel key={agent.id} agent={agent} compact />}
          </Box>
        </Sheet>
      )}
      {heldRelays.held.length > 0 && (
        <Box
          data-testid="orchestrator-peek-held-relays"
          sx={{ flex: '0 1 auto !important', minHeight: 0, maxHeight: '35%', overflowY: 'auto' }}
        >
          {heldRelays.held.map(entry => (
            <HeldRelayRow key={entry.id} held={entry} onResolve={heldRelays.resolve} onOpenSession={actions.open} />
          ))}
        </Box>
      )}
      <ReplyBox
        key={JSON.stringify([hostId, agent.id])}
        agentId={agent.id}
        hostId={hostId}
        canAttach={capabilities.attachments}
        canSendQueuedNow={turnRunning}
        onSent={refresh}
        onSendingChange={noteSending}
        // Escape closes the drawer, so it must not stop the agent as well.
        stopTurn={{ streaming: turnRunning, stop: () => void actions.stop(agent.id), escape: false }}
        renderHistory={queuedMessages => (
          <Box
            ref={conversationRef}
            data-testid="orchestrator-peek-conversation"
            sx={{
              display: 'flex',
              flex: '1 1 0 !important',
              minHeight: 0,
              overflow: 'hidden',
              // A denser type scale for a 320px panel; the main thread keeps the theme's.
              '--joy-fontSize-md': '0.875rem',
              '--joy-fontSize-sm': '0.8125rem',
              '& > *': { minWidth: 0 },
              '& [data-testid="chat-thread"] > *': { px: 0.5, py: 1, rowGap: 1.5 },
              '& [data-testid="chat-message-user"]': { px: 1.25, py: 0.75, maxWidth: '92%', borderRadius: 'md' },
            }}
          >
            <MessageThread
              compact
              messages={messages}
              queuedMessages={queuedMessages}
              seedPrompt={agent.seedPrompt}
              sessionId={agent.id}
              streaming={agent.state === 'working'}
              footer={turnStatus}
              emptySession={work ? turnStatus : undefined}
              onRespond={(approvalId, answer) => {
                setActionError(null);
                void hostChat
                  .respondToApproval(agent.id, approvalId, answer)
                  .then(refresh, error => setActionError(errorText(error)));
              }}
              onContinue={() => rerun(id => hostChat.continueTurn(id))}
              // Only on a failed turn: regenerating a finished worker would set its task running again.
              {...(agent.state === 'failed' && { onRegenerate: () => rerun(id => hostChat.regenerateTurn(id)) })}
            />
          </Box>
        )}
        actionButton={
          <Dropdown open={visible && actionsOpen} onOpenChange={(_event, open) => setActionsOpen(visible && open)}>
            <ButtonGroup size="sm" variant="outlined" color="neutral" data-testid="orchestrator-peek-actions">
              <Button data-testid="orchestrator-peek-open-btn" onClick={() => actions.open(agent.id)}>
                Open
              </Button>
              <MenuButton
                aria-label="More agent actions"
                data-testid="orchestrator-peek-actions-menu-btn"
                sx={{ px: 0.75 }}
              >
                <CaretDownIcon />
              </MenuButton>
            </ButtonGroup>
            <Menu size="sm" placement="top-start" data-testid="orchestrator-peek-actions-menu">
              {canStop && (
                <MenuItem
                  color="danger"
                  data-testid="orchestrator-peek-stop-btn"
                  onClick={() => void actions.stop(agent.id)}
                >
                  Stop
                </MenuItem>
              )}
              <MenuItem
                data-testid="orchestrator-peek-archive-btn"
                onClick={() => {
                  actions.archive(agent.id);
                  onClose();
                }}
              >
                Archive
              </MenuItem>
            </Menu>
          </Dropdown>
        }
      />
    </Box>
  );
}
