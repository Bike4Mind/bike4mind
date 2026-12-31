import { z } from 'zod';
import { rateLimitMessage } from '../../rateLimit';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import type { TransportResponse } from '../../transport/types';
import { NOTEBOOKS_FORBIDDEN } from './turns';

const notebookSchema = z.object({
  id: z.string(),
  untrusted_name: z.string(),
  updated_at: z.string().nullable(),
  score: z.number().nullable().describe('Similarity of the best matching message; null when listing.'),
  untrusted_snippet: z.string().nullable(),
});

interface UpstreamSession {
  id?: unknown;
  name?: unknown;
  lastUpdated?: unknown;
}

interface UpstreamScore {
  sessionId?: unknown;
  sessionName?: unknown;
  maxSimilarity?: unknown;
  bestMatch?: { snippet?: unknown };
}

/**
 * The message for a failed searchSessions call, shared with `search` (toolsets/searchFetch). `alternative` is the
 * caller's free fallback, offered after the fix, e.g. "omit query to list recent notebooks".
 */
export function searchFailure(res: TransportResponse, alternative?: string): string {
  const { status } = res;
  const body = (res.json ?? {}) as { errorCode?: unknown; error?: unknown };
  const or = alternative ? `, or ${alternative}` : '';
  if (status === 403) return `${NOTEBOOKS_FORBIDDEN} Or AI features or spending are off on the account.`;
  if (status === 422 && body.errorCode === 'insufficient_credits')
    return `Not enough credits for a notebook search. Add credits in Bike4Mind${or}.`;
  if (status === 422 && body.errorCode === 'spend_cap_exceeded' && typeof body.error === 'string')
    return alternative ? `${body.error} ${alternative[0].toUpperCase()}${alternative.slice(1)}.` : body.error;
  if (status === 429) return rateLimitMessage(res);
  return `Searching notebooks failed with HTTP ${status}. Try again shortly${or}.`;
}

const LIST_INSTEAD = 'omit query to list recent notebooks';

export const searchNotebooks = defineTool({
  name: 'search_notebooks',
  title: 'Search notebooks',
  description:
    'Finds your notebooks. With no query, lists them newest first, paginated. With a query, ranks them by ' +
    'meaning in one page of up to limit results; that search spends credits. Read one with read_notebook. ' +
    `${UNTRUSTED_NOTE}`,
  toolset: 'notebooks',
  scope: 'notebooks:read',
  // listSessions and searchSessions accept notebooks:write too.
  stdioAlternateScopes: ['notebooks:write'],
  // Not idempotent: each search with a query bills credits.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    query: z.string().trim().max(500).optional().describe('What to look for. Omit to list recent notebooks.'),
    min_similarity: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('With query: the lowest similarity a message needs to match. Default 0.3.'),
    ...paginationInput,
  },
  outputSchema: envelope(
    z.object({
      notebooks: z.array(notebookSchema),
      next_cursor: z.string().nullable(),
      partial: z.boolean().optional().describe('True when some messages were too new to be searched.'),
    })
  ),
  stdioAliases: [
    {
      name: 'list_notebooks',
      inputSchema: {
        search: z.string().optional().describe('No longer supported; use search_notebooks with query.'),
        limit: z.number().int().min(1).max(100).default(25),
        page: z.number().int().min(1).default(1).describe('Only 1; page on with search_notebooks and cursor.'),
      },
      // The old name filter was free, a query here spends credits, so `search` is refused rather than remapped.
      mapArgs: ({ search, limit, page }) => {
        if (search) throw new Error('search is no longer supported: use search_notebooks with query (spends credits).');
        if (page !== 1) throw new Error('page is no longer supported: use search_notebooks with next_cursor.');
        return { limit };
      },
    },
    {
      name: 'search_knowledge_base',
      inputSchema: {
        query: z.string().describe('The search query'),
        limit: z.number().int().min(1).max(100).default(10),
        minSimilarity: z.number().min(0).max(1).optional().describe('Minimum cosine similarity threshold'),
      },
      mapArgs: ({ query, limit, minSimilarity }) => ({ query, limit, min_similarity: minSimilarity }),
    },
  ],
  async handler({ query, min_similarity, limit, cursor }, ctx) {
    if (!query && min_similarity !== undefined) return fail('min_similarity applies to a search: pass query too.');
    if (!query) {
      const res = await ctx.transport.call('listSessions', { query: { limit, cursor } });
      if (res.status === 422) return fail(CURSOR_HINT);
      if (res.status === 403) return fail(NOTEBOOKS_FORBIDDEN);
      if (res.status !== 200) return fail(`Listing notebooks failed with HTTP ${res.status}. Try again shortly.`);
      const body = (res.json ?? {}) as { data?: UpstreamSession[]; next_cursor?: unknown };
      return ok({
        notebooks: (body.data ?? []).map(s => ({
          id: String(s.id ?? ''),
          untrusted_name: String(s.name ?? ''),
          updated_at: s.lastUpdated == null ? null : String(s.lastUpdated),
          score: null,
          untrusted_snippet: null,
        })),
        next_cursor: typeof body.next_cursor === 'string' ? body.next_cursor : null,
      });
    }
    if (cursor)
      return fail(
        'A search with a query returns one page and takes no cursor. Omit cursor, or omit query to page the list.'
      );
    const res = await ctx.transport.call('searchSessions', {
      body: { query, topK: limit, ...(min_similarity !== undefined ? { minSimilarity: min_similarity } : {}) },
    });
    if (res.status !== 200) return fail(searchFailure(res, LIST_INSTEAD));
    const body = (res.json ?? {}) as { sessionIds?: unknown[]; scores?: UpstreamScore[]; partial?: unknown };
    const scores = new Map((body.scores ?? []).map(s => [String(s.sessionId ?? ''), s]));
    return ok({
      notebooks: (body.sessionIds ?? []).map(raw => {
        const id = String(raw);
        const s = scores.get(id);
        return {
          id,
          untrusted_name: typeof s?.sessionName === 'string' ? s.sessionName : '',
          updated_at: null,
          score: typeof s?.maxSimilarity === 'number' ? s.maxSimilarity : null,
          untrusted_snippet: typeof s?.bestMatch?.snippet === 'string' ? s.bestMatch.snippet : null,
        };
      }),
      next_cursor: null,
      ...(body.partial === true ? { partial: true } : {}),
    });
  },
});
