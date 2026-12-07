import { z } from 'zod';
import type { LocalHistoryResult, LocalHistoryState } from '../history';
import { chatSessionSummaryPayloadSchema } from './payloads';

/*
 * Local search history, behind the `history` capability (since 1.6): the opt-in index of what the
 * user chose to keep searchable on this host. A session opts in or out; the sidebar search reads
 * the index; Settings clears it. A host that advertises the capability serves all four methods.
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
} as const;

export const historyNotifications = {
  'history/changed': { params: z.strictObject({ state: historyStateSchema }) },
} as const;
