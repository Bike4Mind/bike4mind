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

/** What the caller said in the turns before this one, as ElevenLabs still holds them. */
const earlierUserTexts = (messages: OpenAIChatRequest['messages']) =>
  messages
    .slice(0, -1)
    .filter(m => m.role === 'user' && typeof m.content === 'string')
    .map(m => (m.content as string).trim());

const isVoiceTurn = (q: RecentQuest): q is RecentQuest & { prompt: string } =>
  !q.deletedAt && q.promptMeta?.session?.inputMode === 'voice' && !!q.prompt;

const startedAt = (q: RecentQuest) => (q.timestamp ? new Date(q.timestamp).getTime() : 0);

const replaceable = (q: RecentQuest, now: number) =>
  q.status === 'running' || (q.status === 'stopped' && !!q.timestamp && now - startedAt(q) <= STOPPED_TURN_WINDOW_MS);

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
  const history = new Set(earlierUserTexts(messages));
  return recent
    .filter(q => isVoiceTurn(q) && replaceable(q, now) && q.prompt !== message && !history.has(q.prompt.trim()))
    .map(q => q.id);
}

/**
 * Earlier copies of this very turn, oldest first. ElevenLabs also re-sends a turn word for word, when
 * the caller pauses and goes on without changing the transcript, and closes the request it drops.
 * Turns right before this one with the same words were really said and are not copies. Only those
 * count: the same words from further back ("Yes.") belong to quests older than `recent`.
 */
export function repeatedTurnIds(
  recent: RecentQuest[],
  message: string,
  messages: OpenAIChatRequest['messages'],
  now = Date.now()
): string[] {
  const said = message.trim();
  const earlier = earlierUserTexts(messages);
  let heard = 0;
  while (heard < earlier.length && earlier[earlier.length - 1 - heard] === said) heard++;
  return recent
    .filter(q => isVoiceTurn(q) && q.prompt === message)
    .sort((a, b) => startedAt(a) - startedAt(b))
    .filter((q, index) => index >= heard && replaceable(q, now))
    .map(q => q.id);
}

interface TurnHistory {
  getMostRecentChatHistory: (sessionId: string, limit: number) => Promise<{ id: string }[]>;
}

/**
 * The same quest reads, with `hiddenIds` left out of the history a reply is built from. A replaced
 * turn is still in the chat while its replacement runs; left in the history, the model sees the
 * caller say the same thing twice and answers that.
 */
export function questsHidingTurns<R extends TurnHistory>(quests: R, hiddenIds: string[]): R {
  const hidden = new Set(hiddenIds);
  const getMostRecentChatHistory: TurnHistory['getMostRecentChatHistory'] = async (sessionId, limit) => {
    const items = await quests.getMostRecentChatHistory(sessionId, limit + hidden.size);
    return items.filter(item => !hidden.has(item.id)).slice(0, limit);
  };
  // A Proxy, as ownerRereadAs in @bike4mind/server-utils: a repository's methods need it as `this`.
  return new Proxy(quests, {
    get(target, prop) {
      if (prop === 'getMostRecentChatHistory') return getMostRecentChatHistory;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' && !Object.hasOwn(target, prop) ? value.bind(target) : value;
    },
  });
}
