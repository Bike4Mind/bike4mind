import { HOST_STOPPED_STOP, type ChatMessage, type ChatSession, type ChatToolCall } from '@shared/chat';
import { MISSING_TASK_RESULT_EVIDENCE, MISSING_TASK_RESULT_REASON } from '@shared/agentState';
import type { WorkerTask } from '@shared/orchestration';

/*
 * Work a stored session shows as still in flight. Only a running host finishes such work, so a
 * host starting up finds it exactly where the last one stopped under it: the startup sweep
 * (host/recovery/startupSweep) settles it, and SessionStore's summary index remembers per file
 * whether any is there, so the sweep opens only those transcripts.
 *
 * A reply is stored whole when it settles (see ChatService.settleReply), so a turn the host
 * stopped under leaves the user's prompt as the last thing said, with nothing after it.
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

export function hasInterruptedWork(session: ChatSession): boolean {
  if (unfinishedTask(session.workerTask)) return true;
  if (ownedBySource(session)) return false;
  const last = lastSpoken(session.messages);
  if (!last) return false;
  if (last.role === 'user') return true;
  return last.toolCalls?.some(call => UNFINISHED_CALL.has(call.status)) ?? false;
}

/**
 * Settles what hasInterruptedWork found, at `at`: the turn is marked stopped by the host (which
 * offers Continue, see isResumableStop), its unfinished tool calls fail, and an unfinished worker
 * task is blocked the way ChatService.settleSpawnedTurn blocks one whose turn ended without a
 * result. Returns null when there is nothing to settle, so a second run changes nothing.
 */
export function settleInterruptedWork(session: ChatSession, at: string): ChatSession | null {
  if (!hasInterruptedWork(session)) return null;
  let messages = session.messages;
  const last = ownedBySource(session) ? undefined : lastSpoken(messages);
  if (last?.role === 'user') {
    messages = [
      ...messages,
      { id: `host-stopped-${last.id}`, role: 'assistant', content: '', stopReason: HOST_STOPPED_STOP, createdAt: at },
    ];
  } else if (last?.toolCalls?.some(call => UNFINISHED_CALL.has(call.status))) {
    const settled: ChatMessage = {
      ...last,
      toolCalls: last.toolCalls.map(call =>
        UNFINISHED_CALL.has(call.status) ? { ...call, status: 'error', error: INTERRUPTED_CALL_ERROR } : call
      ),
      ...(last.stopReason || last.error ? {} : { stopReason: HOST_STOPPED_STOP }),
    };
    messages = messages.map(message => (message === last ? settled : message));
  }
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
