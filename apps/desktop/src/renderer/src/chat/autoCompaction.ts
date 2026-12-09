import type { ChatMessage } from '@shared/chat';

/**
 * A compaction main ran on its own at the context limit, before the turn it belongs to went out.
 *
 * 'failed' outlives the compaction: the turn went out uncompacted, and the thread says so under
 * the prompt that triggered it until the next send or a session switch.
 */
export type AutoCompaction =
  { status: 'running'; startedAt: number } | { status: 'failed'; error: string; afterMessageId: string | null };

/** The last prompt the user typed, which is the one a compaction at the start of a turn ran for. */
export function lastPromptId(messages: readonly ChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === 'user' && !message.relay && !message.system && !message.automatic && !message.boundary)
      return message.id;
  }
  return null;
}

/**
 * Which message the failure row sits under: the prompt recorded when it failed, or - once a
 * reload has replaced that optimistic id with the stored one - the last prompt in the thread.
 * Null draws it at the foot of the thread.
 */
export function failureAnchor(compaction: AutoCompaction | null, messages: readonly ChatMessage[]): string | null {
  if (compaction?.status !== 'failed') return null;
  const recorded = compaction.afterMessageId;
  if (recorded !== null && messages.some(message => message.id === recorded)) return recorded;
  return lastPromptId(messages);
}
