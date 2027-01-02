import { isAgentSession, type ChatSession } from '@shared/chat';
import { findSessionMentions } from '@shared/sessionMention';
import { isTypedHere } from '@shared/threadRewind';

/** Parent links followed to a chat's root. Spawn depth is capped far below this; it only bounds a corrupt cycle. */
const MAX_PARENT_HOPS = 16;

/** The reader of stored sessions that typed-text needs; a SessionStore satisfies it. */
export type SessionReader = { get(id: string): Promise<ChatSession | null | undefined> };

/**
 * What a person typed in the chat that a call belongs to: user messages only, never the app's own
 * (relays, automatic turns, skill bodies) or a spawned session's seed brief, which a model wrote.
 *
 * A sub-agent has no typed text of its own, so it takes the root chat's; with the root gone, none.
 * A side chat the user branched is theirs and reads its own messages.
 */
export async function userTypedText(store: SessionReader, sessionId: string): Promise<string[]> {
  const own = await store.get(sessionId);
  if (!own) return [];
  const source = isAgentSession(own) ? await rootChat(store, own) : own;
  return typedMessages(source);
}

/**
 * What the person typed to open the turn now running, for a decision that waives a card on their say-so
 * (permissions/statedConsent.ts). Null unless the session's latest user message was typed here: a turn opened
 * by another session, the app, a loop, a skill or a spawn brief carries no instruction, and neither does an
 * earlier turn.
 *
 * A sub-agent's session is read like any other, and only for what was typed in it, never the root chat's text. Its
 * brief must be stored as its `seed` message: one stopped or failed before that has the brief handed back to its
 * composer (ChatService.abandonSpawn), where sending it would mark the model's words as typed.
 */
export async function currentTurnTypedText(
  store: SessionReader,
  sessionId: string
): Promise<{ messageId: string; text: string; at: string } | null> {
  const session = await store.get(sessionId);
  if (!session) return null;
  if (isAgentSession(session) && !session.messages.some(message => message.seed)) return null;
  const latest = session.messages.findLast(message => message.role === 'user');
  if (!latest || !isTypedHere(latest)) return null;
  return { messageId: latest.id, text: withoutMentions(latest.typedText ?? ''), at: latest.createdAt };
}

async function rootChat(store: SessionReader, from: ChatSession): Promise<ChatSession | null> {
  let current = from;
  const seen = new Set([current.id]);
  for (let hop = 0; hop < MAX_PARENT_HOPS && current.origin; hop += 1) {
    const parent = await store.get(current.origin.parentSessionId);
    if (!parent || seen.has(parent.id)) return null;
    seen.add(parent.id);
    current = parent;
  }
  return current.origin ? null : current;
}

function typedMessages(session: ChatSession | null): string[] {
  if (!session) return [];
  return session.messages.filter(isTypedHere).map(message => withoutMentions(message.typedText ?? ''));
}

/** A mention's title is the mentioned chat's, not words the person typed. */
function withoutMentions(text: string): string {
  return findSessionMentions(text)
    .reverse()
    .reduce((rest, { start, end }) => `${rest.slice(0, start)}${rest.slice(end)}`, text);
}
