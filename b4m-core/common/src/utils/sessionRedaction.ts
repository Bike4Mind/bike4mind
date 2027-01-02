import type { ISession } from '../types/entities/SessionTypes';

/**
 * Session fields that are SERVER-OWNED and must never be serialized to a client.
 *
 * `systemPromptText` holds proprietary, server-authored prompts (the optimizer,
 * medical-reference, and pathway-generator product surfaces). It is set at session creation
 * - by the server, or by a caller supplying it in the `sessions/create` body, which that
 * route's schema accepts - and consumed server-side by the completion engine; no client
 * consumer reads it. Returning it on a session read leaks the prompt to anyone who can
 * access the session, including a non-entitled user it was deliberately shared with.
 *
 * `preauthorizedLakeIds` records a manager's manage-but-not-member admission to a lake (see
 * ISession.preauthorizedLakeIds) - an authorization detail set once by pages/api/v1/sessions/index.ts,
 * not something a client consumer reads or needs to render.
 *
 * `conversationContext` is a server-side digest (repo slugs, PR/issue numbers, tracker keys)
 * extracted from the owner's tool results to seed later turns. No client consumer reads it, and
 * the admin support route that discloses it reads it from the database, not through this strip.
 *
 * `ownerPinnedFileIds` records which pinned files the notebook owner pinned, and is what lets a reader open them.
 *
 * This list is the single source of truth: add a field here and every response boundary
 * that routes through {@link redactSessionForClient} inherits the redaction. Any future
 * need to echo a server-owned field to its owner must be a dedicated, separately-authorized
 * endpoint - never a relaxation of this strip.
 */
export const SERVER_OWNED_SESSION_FIELDS = [
  'systemPromptText',
  'preauthorizedLakeIds',
  'conversationContext',
  'ownerPinnedFileIds',
] as const;

/**
 * Keys of `session.origin` that are server-owned. `origin.channel` is display data the sidebar
 * reads; `apiKeyId` names the creating key. Shared with the WS data-subscribe projection.
 */
export const SERVER_OWNED_SESSION_ORIGIN_FIELDS = ['apiKeyId'] as const;

export type ServerOwnedSessionField = (typeof SERVER_OWNED_SESSION_FIELDS)[number];

/** A session shape safe to serialize to a client - server-owned fields removed. */
export type ClientSession<T> = Omit<T, ServerOwnedSessionField>;

/**
 * Strip server-owned fields from a single session for client serialization.
 *
 * Returns a SHALLOW COPY with the fields removed - it MUST NOT mutate the input. The
 * same in-memory session object is read for `systemPromptText` before being returned in
 * some handlers (e.g. a chat route reads it at request time, then responds), and the
 * completion engine shares the `findById`/`toJSON` plain-object reads with client routes.
 * Mutating in place would starve the engine of the prompt.
 *
 * Null/undefined pass through unchanged so callers can redact optional results directly.
 */
export function redactSessionForClient<T extends Partial<ISession>>(session: T): ClientSession<T>;
export function redactSessionForClient<T extends Partial<ISession>>(session: T | null): ClientSession<T> | null;
export function redactSessionForClient<T extends Partial<ISession>>(
  session: T | null | undefined
): ClientSession<T> | null | undefined;
export function redactSessionForClient<T extends Partial<ISession>>(
  session: T | null | undefined
): ClientSession<T> | null | undefined {
  if (session == null) return session;
  // Normalize Mongoose documents to a plain object first. Many read paths return live
  // documents and rely on `res.json` calling their `toJSON()`; spreading a live document
  // copies internal state (`_doc`/`$__`), not the fields. Duck-typed so this helper stays
  // free of a Mongoose dependency.
  const maybeDoc = session as { toJSON?: () => Record<string, unknown> };
  const plain = typeof maybeDoc.toJSON === 'function' ? maybeDoc.toJSON() : session;
  const clientSession = { ...plain } as Record<string, unknown>;
  for (const field of SERVER_OWNED_SESSION_FIELDS) {
    delete clientSession[field];
  }
  const origin = clientSession.origin as Record<string, unknown> | null | undefined;
  if (origin && typeof origin === 'object') {
    const publicOrigin = { ...origin };
    for (const field of SERVER_OWNED_SESSION_ORIGIN_FIELDS) {
      delete publicOrigin[field];
    }
    clientSession.origin = publicOrigin;
  }
  return clientSession as ClientSession<T>;
}

/** Strip server-owned fields from an array of sessions for client serialization. */
export function redactSessionsForClient<T extends Partial<ISession>>(sessions: T[]): ClientSession<T>[] {
  return sessions.map(session => redactSessionForClient(session));
}
