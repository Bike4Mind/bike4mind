import { useEffect, useMemo, useState } from 'react';
import Box from '@mui/joy/Box';
import type { ChatMessage, ChatStreamEvent, ChatUsage, ModelPhase } from '@shared/chat';
import { sessionEvents } from '../host/sessionEvents';
import { hostForSession } from '../host/sessionHost';
import { presentReply } from './codeStream';
import { roundsOf } from './replyRounds';
import {
  COMPACTING_LABEL,
  EVENT_STAMP_RESOLUTION_MS,
  REASONING_TAIL_CHARS,
  describeActivity,
  totalTokens,
  writingProse,
  type TurnActivity,
  type TurnProgress,
} from './statusLine';
import { TurnStatus } from './TurnStatus';
import { workspacePhrase, type WorkspaceProgress } from './workspaceProgress';

/** What a session is busy with, from the click that sent a message until its turn ends. */
export type SessionWork =
  | { kind: 'sending'; since: number }
  | { kind: 'compacting'; since: number }
  | { kind: 'preparing'; progress: WorkspaceProgress }
  | { kind: 'turn'; messageId: string; startedAt: number };

/** The parts of a turn its stored messages do not carry, as useChat keeps them for the main chat. */
interface LiveSignals {
  lastEventAt: number;
  phase: ModelPhase | null;
  reasoning?: string;
  usage?: ChatUsage;
}

export function foldSignals(current: LiveSignals, event: ChatStreamEvent, reasoning: string, at: number): LiveSignals {
  const due = at - current.lastEventAt >= EVENT_STAMP_RESOLUTION_MS;
  switch (event.type) {
    case 'start':
    case 'done':
    case 'error':
      return { lastEventAt: at, phase: null };
    case 'phase':
      return { ...current, phase: event.phase, lastEventAt: at };
    case 'usage':
      return { ...current, usage: event.usage };
    case 'reasoning':
      return current.reasoning !== undefined && !due ? current : { ...current, reasoning, lastEventAt: at };
    case 'tool-start':
      return { ...current, phase: null, reasoning: undefined, lastEventAt: at };
    case 'delta':
    case 'tool-end':
    case 'tool-progress':
      return !due && current.reasoning === undefined ? current : { ...current, reasoning: undefined, lastEventAt: at };
    default:
      return current;
  }
}

function useLiveSignals(sessionId: string): LiveSignals {
  // Seeded with now: a panel opened mid-turn has not seen how long the stream has been quiet.
  const [signals, setSignals] = useState<LiveSignals>(() => ({ lastEventAt: Date.now(), phase: null }));
  useEffect(() => {
    let reasoning = '';
    setSignals({ lastEventAt: Date.now(), phase: null });
    return sessionEvents.subscribe(
      { hostId: hostForSession(sessionId), sessionId },
      {
        event: event => {
          if (event.type === 'reasoning') reasoning = (reasoning + event.text).slice(-REASONING_TAIL_CHARS);
          else if (event.type !== 'phase' && event.type !== 'usage') reasoning = '';
          const tail = reasoning;
          const at = Date.now();
          setSignals(current => foldSignals(current, event, tail, at));
        },
      }
    );
  }, [sessionId]);
  return signals;
}

/**
 * The main chat's turn line for a session shown outside it (Studio's Direct chat, the agent drawer).
 * It follows the session's events itself, so neither they nor its clock re-render the thread.
 */
export function SessionTurnStatus({
  sessionId,
  messages,
  work,
}: {
  sessionId: string;
  messages: readonly ChatMessage[];
  work: SessionWork | null;
}) {
  const { phase, reasoning, usage, lastEventAt } = useLiveSignals(sessionId);
  const replyId = work?.kind === 'turn' ? work.messageId : undefined;
  const reply = useMemo(
    () => (replyId === undefined ? undefined : messages.find(message => message.id === replyId)),
    [messages, replyId]
  );
  const pendingCode = useMemo(
    () => (reply ? presentReply(roundsOf(reply).at(-1)?.text ?? '', true).pending : null),
    [reply]
  );
  if (!work) return null;

  let turn: TurnProgress;
  let activity: TurnActivity;
  if (work.kind === 'turn') {
    turn = { startedAt: work.startedAt, tokens: totalTokens(usage), usage, lastEventAt };
    activity = describeActivity(reply?.toolCalls ?? [], writingProse(reply), pendingCode, reasoning, phase);
  } else if (work.kind === 'preparing') {
    turn = { startedAt: work.progress.since, tokens: null };
    activity = { kind: 'tool', label: workspacePhrase(work.progress) };
  } else {
    turn = { startedAt: work.since, tokens: null };
    activity = { kind: 'tool', label: work.kind === 'compacting' ? COMPACTING_LABEL : 'Starting...' };
  }

  return (
    // Hidden rather than unmounted while the turn waits on the user: TurnStatus holds its clock through the wait.
    <Box hidden={activity.kind === 'approval'} data-testid="session-turn-status">
      <TurnStatus turn={turn} activity={activity} />
    </Box>
  );
}
