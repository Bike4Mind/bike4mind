import type { OpenAIChatRequest } from '@bike4mind/voice';

interface RecentQuest {
  id: string;
  prompt?: string | null;
  status?: string | null;
  timestamp?: Date | string | null;
  deletedAt?: Date | string | null;
  promptMeta?: { session?: { inputMode?: string } } | null;
}

/** How long a stopped voice turn can still be replaced: ElevenLabs cancels a turn and re-sends it within seconds. */
export const STOPPED_TURN_WINDOW_MS = 10_000;

/**
 * Voice turns that this request replaces. When the caller's transcript is revised mid-turn, ElevenLabs
 * sends the turn again with the new text and drops the old one from the history; the old turn's quest
 * would otherwise stay in the chat as a near-duplicate. The old turn may still be running, or already
 * stopped because ElevenLabs closed its request.
 */
export function supersededTurnIds(
  recent: RecentQuest[],
  message: string,
  messages: OpenAIChatRequest['messages'],
  now = Date.now()
): string[] {
  const history = new Set(
    messages
      .slice(0, -1)
      .filter(m => m.role === 'user' && typeof m.content === 'string')
      .map(m => (m.content as string).trim())
  );
  const replaceable = (q: RecentQuest) =>
    q.status === 'running' ||
    (q.status === 'stopped' && !!q.timestamp && now - new Date(q.timestamp).getTime() <= STOPPED_TURN_WINDOW_MS);
  return recent
    .filter(
      q =>
        !q.deletedAt &&
        replaceable(q) &&
        q.promptMeta?.session?.inputMode === 'voice' &&
        !!q.prompt &&
        q.prompt !== message &&
        !history.has(q.prompt.trim())
    )
    .map(q => q.id);
}
