import { isAgentSession, type ChatSession } from '../../shared/chat';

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
  return session.messages
    .filter(
      message =>
        message.role === 'user' &&
        !message.system &&
        !message.skill &&
        !message.seed &&
        !message.relay &&
        !message.automatic &&
        !message.boundary &&
        !message.sideChatOf
    )
    .map(message => message.content);
}
