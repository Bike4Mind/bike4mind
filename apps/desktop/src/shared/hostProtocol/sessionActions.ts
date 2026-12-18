import { z } from 'zod';
import { userTaskActionSchema } from '../orchestration';
import { LOCAL_COPY_REASONS } from '../webLinkedChat';
import { chatSessionPayloadSchema, chatSessionSummaryPayloadSchema } from './payloads';

/*
 * Session actions, behind the `sessionActions` capability: clearing and compacting the model's
 * context, pinning, and the user's decisions about a worker's task. A host that advertises the
 * capability serves all four.
 *
 * Every change reaches the other connections through the notifications a session already has: a
 * clear or a compact appends a boundary message, so a subscriber gets it as a `message` stream
 * event and a client resuming from an older cursor replays it (the transcript only grows, so
 * its epoch is unchanged); a pin or a task decision is a session/summaryChanged.
 */

const sessionId = z.string().min(1).max(64);

/**
 * A refusal is a result, not an error: "still replying" is something the user asked for and is
 * entitled to read back. `localCopy` is set when the session is a synced web chat, which needs a
 * local copy before it can have its context changed.
 */
const contextBoundaryResult = z.discriminatedUnion('ok', [
  // The session as it now stands, so the client that asked draws the boundary without a read.
  z.strictObject({ ok: z.literal(true), session: chatSessionPayloadSchema }),
  z.strictObject({ ok: z.literal(false), error: z.string(), localCopy: z.enum(LOCAL_COPY_REASONS).optional() }),
]);

export const sessionActionsMethods = {
  // Nothing is deleted: the model stops seeing what came before the boundary.
  'session/clearContext': { params: z.strictObject({ sessionId }), result: contextBoundaryResult },
  // Summarises the conversation and carries only the summary across; all or nothing, and refused
  // while a turn is replying. `focus` steers the summary.
  'session/compact': {
    params: z.strictObject({ sessionId, focus: z.string().max(8000).optional() }),
    result: contextBoundaryResult,
  },
  // sessionNotFound for an unknown session.
  'session/setPinned': {
    params: z.strictObject({ sessionId, pinned: z.boolean() }),
    result: z.strictObject({ summary: chatSessionSummaryPayloadSchema }),
  },
  // The user's decision about the task a worker session runs (never the worker's own report).
  // Refused with a plain error when the session has no task or a decision is already running.
  'task/action': {
    params: z.strictObject({ sessionId, action: userTaskActionSchema }),
    result: z.strictObject({ summary: chatSessionSummaryPayloadSchema }),
  },
} as const;
