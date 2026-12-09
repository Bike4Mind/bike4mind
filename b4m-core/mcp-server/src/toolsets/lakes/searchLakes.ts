import { z } from 'zod';
import { envelope, fail, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import type { TransportResponse } from '../../transport/types';

const MAX_LAKES = 2;
const DEFAULT_RETRY_SECONDS = 60;

const passageSchema = z.object({
  lake: z.string(),
  file_id: z.string(),
  untrusted_file_name: z.string(),
  score: z.number(),
  untrusted_text: z.string(),
});

const lakeStatusSchema = z.object({
  id: z.string(),
  status: z.enum(['ok', 'rate_limited', 'not_found', 'error', 'skipped']),
  message: z.string().optional(),
  retry_after_seconds: z.number().optional(),
  embedding_model: z
    .string()
    .optional()
    .describe('Model the lake was indexed with; scores compare only within a lake.'),
  partial_results: z.boolean().optional().describe('True when files still indexing or paused were left out.'),
  indexing_files: z.number().optional(),
  paused_files: z.number().optional(),
});

interface UpstreamSearch {
  results?: { file_id?: unknown; file_name?: unknown; chunk_text?: unknown; score?: unknown }[];
  partial_results?: unknown;
  embedding_model?: unknown;
  retrieval_unavailable?: { indexing_files?: unknown; paused_files?: unknown };
}

/** Seconds from a `Retry-After` header (delta-seconds or HTTP date); the fallback when absent or unreadable. */
export function retryAfterSeconds(headers: Record<string, string>, now = Date.now()): number {
  const raw = headers['retry-after']?.trim();
  if (!raw) return DEFAULT_RETRY_SECONDS;
  if (/^\d+$/.test(raw)) return Math.max(1, Number(raw));
  const at = Date.parse(raw);
  return Number.isNaN(at) ? DEFAULT_RETRY_SECONDS : Math.max(1, Math.ceil((at - now) / 1000));
}

/** Why a search call failed, in words a model can act on. */
function failure(res: TransportResponse): {
  status: 'rate_limited' | 'not_found' | 'error';
  message: string;
  retry?: number;
} {
  const body = (res.json ?? {}) as { errorCode?: unknown; error?: unknown };
  switch (res.status) {
    case 429: {
      const retry = retryAfterSeconds(res.headers);
      return {
        status: 'rate_limited',
        retry,
        message: `Lake search is rate limited (10 searches a minute shared with the app, or this key's own limit). Retry in ${retry} seconds.`,
      };
    }
    case 404:
      return {
        status: 'not_found',
        message:
          'No searchable lake with that id or slug is visible to this key (it may not be active yet). Call list_lakes for ids.',
      };
    case 403:
      return {
        status: 'error',
        message:
          'Lake search was refused: the key needs datalake:query, Data Lakes are off on this deployment, or spending is frozen on the account.',
      };
    case 422:
      return body.errorCode === 'insufficient_credits'
        ? { status: 'error', message: 'Not enough credits for a lake search. Add credits in Bike4Mind, then retry.' }
        : {
            status: 'error',
            message: `The search request was rejected: ${typeof body.error === 'string' ? body.error : 'invalid input'}.`,
          };
    case 503:
      return {
        status: 'error',
        message: 'Lake search is unavailable: this deployment has no embedding provider key configured.',
      };
    default:
      return { status: 'error', message: `Lake search failed with HTTP ${res.status}. Try again shortly.` };
  }
}

const num = (v: unknown) => (typeof v === 'number' ? v : 0);

export const searchLakes = defineTool({
  name: 'search_lakes',
  title: 'Search data lakes',
  description:
    `Semantic search over up to ${MAX_LAKES} data lakes (ids or slugs from list_lakes). Passages are grouped by ` +
    'lake in the order given, best first within each lake; scores are comparable only within one lake. Each ' +
    'lake searched spends credits and counts toward a limit of 10 lake searches a minute, shared with the app; ' +
    'an id and a slug of the same lake are searched, and billed, twice, so name each lake once. ' +
    `${UNTRUSTED_NOTE}`,
  toolset: 'lakes',
  scope: 'datalake:query',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    query: z.string().trim().min(1).max(4000).describe('What to look for.'),
    lakes: z.array(z.string().min(1).max(200)).min(1).max(MAX_LAKES).describe('Lake ids or slugs.'),
    top_k: z.number().int().min(1).max(50).default(10).describe('Most passages per lake.'),
    min_score: z.number().min(-1).max(1).optional().describe('Lowest similarity score to return.'),
  },
  outputSchema: envelope(z.object({ passages: z.array(passageSchema), lakes: z.array(lakeStatusSchema) })),
  async handler({ query, lakes, top_k, min_score }, ctx) {
    const passages: z.infer<typeof passageSchema>[] = [];
    const statuses: z.infer<typeof lakeStatusSchema>[] = [];
    // One call per lake, in order: both count against the shared limit, and a caller-wide refusal stops the rest.
    let stopped: string | undefined;
    for (const lake of [...new Set(lakes)]) {
      if (stopped) {
        statuses.push({ id: lake, status: 'skipped', message: `Not searched: ${stopped}` });
        continue;
      }
      let res: TransportResponse;
      try {
        res = await ctx.transport.call('searchDataLake', {
          params: { id: lake },
          body: { query, top_k, ...(min_score === undefined ? {} : { min_score }) },
        });
      } catch (err) {
        // Keep what earlier lakes returned: they are already billed.
        statuses.push({ id: lake, status: 'error', message: `Lake search failed: ${(err as Error).message}` });
        continue;
      }
      if (res.status !== 200) {
        const f = failure(res);
        statuses.push({
          id: lake,
          status: f.status,
          message: f.message,
          ...(f.retry ? { retry_after_seconds: f.retry } : {}),
        });
        if (f.status !== 'not_found') stopped = f.message;
        continue;
      }
      const body = (res.json ?? {}) as UpstreamSearch;
      const found = (body.results ?? []).map(r => ({
        lake,
        file_id: String(r.file_id ?? ''),
        untrusted_file_name: String(r.file_name ?? ''),
        score: num(r.score),
        untrusted_text: String(r.chunk_text ?? ''),
      }));
      passages.push(...found.sort((a, b) => b.score - a.score));
      statuses.push({
        id: lake,
        status: 'ok',
        ...(typeof body.embedding_model === 'string' ? { embedding_model: body.embedding_model } : {}),
        partial_results: body.partial_results === true,
        indexing_files: num(body.retrieval_unavailable?.indexing_files),
        paused_files: num(body.retrieval_unavailable?.paused_files),
      });
    }
    if (!statuses.some(s => s.status === 'ok')) {
      return fail([...new Set(statuses.filter(s => s.status !== 'skipped').map(s => s.message))].join(' '));
    }
    return ok({ passages, lakes: statuses });
  },
});
