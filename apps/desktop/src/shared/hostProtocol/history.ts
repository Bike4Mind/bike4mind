import { z } from 'zod';
import type { LocalHistoryResult, LocalHistoryState, LocalMessageSearchResult } from '../history';
import { chatSessionSummaryPayloadSchema } from './payloads';

/*
 * Local search history, behind the `history` capability (since 1.6): the index of what is kept
 * searchable on this host. Chat messages follow the app-wide message search preference
 * (`history/setMessageSearch`) and visited pages each chat's own switch (`history/setForSession`);
 * the sidebar search reads the index; Settings clears it. A host that advertises the capability
 * serves all seven methods.
 *
 * `history/changed` carries the index as it now stands, so the next one repairs a missed one; a
 * client reads `history/state` on connect.
 */

const MAX_QUERY = 2000;
const MAX_RESULTS = 100;

const historyStateSchema = z.strictObject({
  entries: z.number().int().nonnegative(),
}) satisfies z.ZodType<LocalHistoryState>;

const historyResultSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['session', 'page']),
  sessionId: z.string(),
  title: z.string(),
  url: z.string().optional(),
  snippet: z.string(),
  capturedAt: z.string(),
}) satisfies z.ZodType<LocalHistoryResult>;

const messageResultSchema = historyResultSchema.extend({
  mode: z.string(),
  archived: z.boolean(),
}) satisfies z.ZodType<LocalMessageSearchResult>;

// `explicit` is false until the user chooses, so a client can offer the choice once.
const messageSearchStateSchema = z.strictObject({
  enabled: z.boolean(),
  explicit: z.boolean(),
  nudgeDismissed: z.boolean(),
});

const indexingSchema = z.strictObject({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

export const historyMethods = {
  'history/state': { params: z.strictObject({}).optional(), result: z.strictObject({ state: historyStateSchema }) },
  // The summary as it now stands. Null when nothing was applied: the session is gone, or a newer
  // change to the same session superseded this one.
  'history/setForSession': {
    params: z.strictObject({ sessionId: z.string().min(1).max(64), enabled: z.boolean() }),
    result: z.strictObject({ summary: chatSessionSummaryPayloadSchema.nullable() }),
  },
  // An empty query lists nothing. `limit` defaults to the host's own (30) and is capped at 100.
  'history/search': {
    params: z.strictObject({
      query: z.string().max(MAX_QUERY),
      limit: z.number().int().min(1).max(MAX_RESULTS).optional(),
    }),
    result: z.strictObject({ results: z.array(historyResultSchema) }),
  },
  // Forgets every entry of the signed-in scope; the sessions themselves are untouched.
  'history/clear': { params: z.strictObject({}).optional(), result: z.strictObject({ state: historyStateSchema }) },
  // Since 1.7: the sidebar's search, one chat mode at a time, split into message and page hits.
  'history/searchMessages': {
    params: z.strictObject({
      query: z.string().max(MAX_QUERY),
      mode: z.enum(['chat', 'code', 'studio']),
      limit: z.number().int().min(1).max(MAX_RESULTS).optional(),
    }),
    result: z.strictObject({ messages: z.array(messageResultSchema), pages: z.array(messageResultSchema) }),
  },
  // Since 1.7: the app-wide "search message text" preference.
  'history/messageSearch': {
    params: z.strictObject({}).optional(),
    result: z.strictObject({ state: messageSearchStateSchema }),
  },
  // Turning message search off forgets every indexed message; on starts a backfill.
  'history/setMessageSearch': {
    params: z.strictObject({ enabled: z.boolean().optional(), nudgeDismissed: z.literal(true).optional() }),
    result: z.strictObject({ state: messageSearchStateSchema }),
  },
} as const;

export const historyNotifications = {
  'history/changed': { params: z.strictObject({ state: historyStateSchema }) },
  // Since 1.7: backfill progress; a final one with done equal to total ends it.
  'history/indexing': { params: indexingSchema },
  'history/messageSearchChanged': { params: z.strictObject({ state: messageSearchStateSchema }) },
} as const;
