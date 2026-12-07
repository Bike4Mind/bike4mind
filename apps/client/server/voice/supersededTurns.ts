import type { OpenAIChatRequest } from '@bike4mind/voice';

interface RecentQuest {
  id: string;
  prompt?: string | null;
  status?: string | null;
  promptMeta?: { session?: { inputMode?: string } } | null;
}

/**
 * Voice turns still running that this request replaces. When the caller's transcript is revised mid-turn,
 * ElevenLabs sends the turn again with the new text and drops the old one from the history; the old
 * turn's quest would otherwise stay in the chat as a near-duplicate.
 */
export function supersededTurnIds(
  recent: RecentQuest[],
  message: string,
  messages: OpenAIChatRequest['messages']
): string[] {
  const history = new Set(
    messages
      .slice(0, -1)
      .filter(m => m.role === 'user' && typeof m.content === 'string')
      .map(m => (m.content as string).trim())
  );
  return recent
    .filter(
      q =>
        q.status === 'running' &&
        q.promptMeta?.session?.inputMode === 'voice' &&
        !!q.prompt &&
        q.prompt !== message &&
        !history.has(q.prompt.trim())
    )
    .map(q => q.id);
}
