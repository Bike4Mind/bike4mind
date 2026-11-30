import { HOST_STOPPED_STOP, type ChatMessage, type ChatSession, type ChatToolCall } from '@shared/chat';
import { MISSING_TASK_RESULT_EVIDENCE, MISSING_TASK_RESULT_REASON } from '@shared/agentState';
import type { WorkerTask } from '@shared/orchestration';
import type { TurnMarker } from './turnMarkers';

/*
 * Work a stored session shows as still in flight. Only a running host finishes such work, so a
 * host starting up finds it exactly where the last one stopped under it, and the startup sweep
 * (host/recovery/startupSweep) settles it.
 *
 * A turn in flight is known from its turn marker (see turnMarkers): settleMarkedTurn. A session
 * with no marker falls back to what its transcript ends with (lastMessageFallback), which
 * SessionStore's summary index caches per file so the sweep opens only the transcripts it flags.
 */

export const INTERRUPTED_CALL_ERROR = 'The host stopped before this finished.';

const UNFINISHED_CALL: ReadonlySet<ChatToolCall['status']> = new Set(['running', 'awaiting-approval']);

/** The newest message that is part of the conversation rather than an app notice. */
function lastSpoken(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!messages[index].system) return messages[index];
  }
  return undefined;
}

/**
 * An imported transcript nobody has continued here belongs to its source, which writes it and
 * may still be replying to it (see isLinkedReplyRunning): no turn of this host's is in it.
 */
function ownedBySource(session: ChatSession): boolean {
  return session.importOrigin !== undefined && !session.importOrigin.forkedAt;
}

function unfinishedTask(task: WorkerTask | undefined): boolean {
  return task?.state.status === 'running' || task?.state.status === 'queued';
}

function hasUnfinishedCall(message: ChatMessage | undefined): boolean {
  return message?.toolCalls?.some(call => UNFINISHED_CALL.has(call.status)) ?? false;
}

/**
 * FALLBACK for a session with no turn marker: a host from before markers, or a machine crash
 * that lost an unsynced one. A reply is stored whole when it settles (ChatService.settleReply),
 * so a turn the user started and the host stopped under ends on the prompt. Blind to a turn an
 * app notice started, which the marker covers. Delete once markers are the only source.
 */
function lastMessageFallback(session: ChatSession): boolean {
  if (ownedBySource(session)) return false;
  const last = lastSpoken(session.messages);
  if (!last) return false;
  return last.role === 'user' || hasUnfinishedCall(last);
}

/** Whether a session with no turn marker has work to settle; cached as the index's `inFlight`. */
export function hasInterruptedWork(session: ChatSession): boolean {
  return unfinishedTask(session.workerTask) || lastMessageFallback(session);
}

function interruptedReply(id: string, at: string): ChatMessage {
  return { id, role: 'assistant', content: '', stopReason: HOST_STOPPED_STOP, createdAt: at };
}

/** The reply with its unfinished tool calls failed, and marked stopped by the host unless it already says why it stopped. */
function withCallsSettled(message: ChatMessage): ChatMessage {
  return {
    ...message,
    toolCalls: message.toolCalls?.map(call =>
      UNFINISHED_CALL.has(call.status) ? { ...call, status: 'error', error: INTERRUPTED_CALL_ERROR } : call
    ),
    ...(message.stopReason || message.error ? {} : { stopReason: HOST_STOPPED_STOP }),
  };
}

/**
 * Settles what hasInterruptedWork found, for a session with no turn marker, at `at`: the turn is
 * marked stopped by the host (which offers Continue, see isResumableStop), its unfinished tool
 * calls fail, and an unfinished worker task is blocked. Null when there is nothing to settle, so
 * a second run changes nothing.
 */
export function settleInterruptedWork(session: ChatSession, at: string): ChatSession | null {
  if (!hasInterruptedWork(session)) return null;
  let messages = session.messages;
  const last = ownedBySource(session) ? undefined : lastSpoken(messages);
  if (last?.role === 'user') {
    messages = [...messages, interruptedReply(`host-stopped-${last.id}`, at)];
  } else if (last && hasUnfinishedCall(last)) {
    const settled = withCallsSettled(last);
    messages = messages.map(message => (message === last ? settled : message));
  }
  return withTaskSettled(session, messages);
}

/**
 * Settles a session whose turn marker survived the host, at `at`. `marker` is null when the
 * marker could not be read; `fallbackId` then names the reply.
 *
 * The reply is stored only when it settles, so a stored reply under the marker's id is one that
 * ended: the host stopped between storing it and removing the marker, and nothing is changed. A
 * missing one gets a reply marked stopped by the host under that id, which Continue carries on.
 * An unreadable marker gets one unless the conversation already ends on a reply. Either way an
 * unfinished worker task is blocked. Null when there is nothing to settle.
 */
export function settleMarkedTurn(
  session: ChatSession,
  marker: TurnMarker | null,
  fallbackId: string,
  at: string
): ChatSession | null {
  let messages = session.messages;
  const replyId = marker?.replyId;
  const stored = replyId === undefined ? undefined : messages.find(message => message.id === replyId);
  // The very last message, notices included: one the turn answered may be an app notice.
  const last = messages.at(-1);
  if (stored) {
    if (hasUnfinishedCall(stored)) {
      const settled = withCallsSettled(stored);
      messages = messages.map(message => (message === stored ? settled : message));
    }
  } else if (replyId !== undefined) {
    messages = [...messages, interruptedReply(replyId, at)];
  } else if (last?.role === 'assistant') {
    if (hasUnfinishedCall(last)) {
      const settled = withCallsSettled(last);
      messages = messages.map(message => (message === last ? settled : message));
    }
  } else if (!messages.some(message => message.id === fallbackId)) {
    messages = [...messages, interruptedReply(fallbackId, at)];
  }
  if (messages === session.messages && !unfinishedTask(session.workerTask)) return null;
  return withTaskSettled(session, messages);
}

function withTaskSettled(session: ChatSession, messages: ChatMessage[]): ChatSession {
  const task = session.workerTask;
  return {
    ...session,
    messages,
    ...(task && unfinishedTask(task)
      ? {
          workerTask: {
            ...task,
            state: {
              status: 'blocked',
              reason: MISSING_TASK_RESULT_REASON,
              evidence: [MISSING_TASK_RESULT_EVIDENCE],
            },
          },
        }
      : {}),
  };
}
