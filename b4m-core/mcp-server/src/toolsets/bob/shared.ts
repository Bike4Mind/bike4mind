import { z } from 'zod';
import type { LegacyArgs } from '../../tool';
import type { TransportResponse } from '../../transport/types';
import { httpFailure } from '../http';

export const BOB_UNAVAILABLE = 'Bob is not available on this server.';

/** The server's own words: `error`, else `message`, as the CLI's extractServerMessage reads them. */
function bobMessage(res: TransportResponse): string {
  const body = res.json as { error?: unknown; message?: unknown } | undefined;
  for (const text of [body?.error, body?.message]) if (typeof text === 'string' && text.trim()) return text;
  return '';
}

// Must match the catch-all 404 in apps/client/pages/api/[...unmatchedApiPath].ts, which a server without Bob answers.
export const NO_API_ROUTE = 'No API route matches this path';

/**
 * A deployment without Bob: the hosted transport answers 501 for a route it does not link, and over HTTP the route
 * is the catch-all 404, or a 404 with no message from a proxy in front of it.
 */
export function isBobUnavailable(res: TransportResponse): boolean {
  if (res.status === 501) return true;
  if (res.status !== 404) return false;
  const message = bobMessage(res);
  return message === '' || message === NO_API_ROUTE;
}

/** A 2xx `{ ok: false, error }` is Bob refusing (the daily cap, credits), in its own words. */
export function bobRefusal(res: TransportResponse): string | null {
  const body = res.json as { ok?: unknown; error?: unknown } | undefined;
  return body?.ok === false && typeof body.error === 'string' && body.error ? body.error : null;
}

/** Every non-success answer from a Bob route, as a message a model can act on. */
export function bobFailure(res: TransportResponse, action: string, scope: string): string {
  if (isBobUnavailable(res)) return BOB_UNAVAILABLE;
  // A 404 with a message is a run or comparison that does not exist: retrying will not help.
  if (res.status === 404) return `${action} failed: ${bobMessage(res)}.`;
  const body = (res.json ?? {}) as { code?: unknown; required_scopes?: unknown; retryAfterMs?: unknown };
  // Bob's own scope refusal carries `code: missing_scope` rather than the host gate's `required_scopes`.
  if (res.status === 403 && body.code === 'missing_scope') return `${action} was refused: the key needs ${scope}.`;
  if ((res.status === 429 || res.status === 503) && typeof body.retryAfterMs === 'number') {
    return `${bobMessage(res) || 'Bob is busy'} (retry after ${Math.ceil(body.retryAfterMs / 1000)}s).`;
  }
  return bobRefusal(res) ?? httpFailure(res, action, scope);
}

const optional = (schema: z.ZodTypeAny) =>
  (schema instanceof z.ZodDefault ? (schema.unwrap() as z.ZodTypeAny) : schema).optional();

/**
 * Stdio keeps the old CLI tool's camelCase argument names (`renames` maps each to its snake_case one in `shape`), so
 * the snake_case ones are optional there too; the tool's own schema still requires them after the mapping.
 */
export function camelCaseArgs(shape: z.ZodRawShape, renames: Record<string, string>): LegacyArgs {
  const inputSchema: Record<string, z.ZodTypeAny> = {};
  for (const [old, now] of Object.entries(renames)) {
    inputSchema[old] = optional(shape[now] as z.ZodTypeAny).describe(`Deprecated: use ${now}.`);
    inputSchema[now] = optional(shape[now] as z.ZodTypeAny);
  }
  return {
    inputSchema,
    mapArgs: args => {
      const out = { ...args };
      for (const [old, now] of Object.entries(renames)) {
        if (out[old] !== undefined) {
          if (out[now] !== undefined && out[now] !== out[old])
            throw new Error(`${old} and ${now} differ: pass ${now} only.`);
          out[now] = out[old];
        }
        delete out[old];
      }
      return out;
    },
  };
}

// The shape Bob's routes accept for a run or comparison id.
export const bobIdSchema = z.uuid({ message: 'must be a UUID' });

export const organizationIdInput = z
  .string()
  .min(1)
  .max(100)
  .nullable()
  .optional()
  .describe(
    "Organization whose credits pay: an organization id, or null for the key owner's personal account; omit for the account they last selected in the web app."
  );

/** The account field Bob's routes read: absent means the saved payer, null the personal account. */
export const organizationField = (organizationId: string | null | undefined) =>
  organizationId === undefined ? {} : { organizationId };

const runView = z.looseObject({
  runId: z.string(),
  url: z.string(),
  status: z.enum(['reading', 'ok', 'failed']),
  progress: z.object({ done: z.number(), total: z.number() }).nullish(),
  createdAt: z.string(),
  settledAt: z.string().nullish(),
  error: z.string().nullish(),
  scanOnly: z.string().nullish(),
  reportMarkdown: z.string().nullish(),
  appPath: z.string(),
  publishedPath: z.string().nullish(),
  visibility: z.string().nullish(),
});

const comparisonView = z.looseObject({
  comparisonId: z.string(),
  status: z.enum(['reading', 'ok', 'failed']),
  you: runView.nullable(),
  them: runView.nullable(),
  summaryMarkdown: z.string().nullish(),
  appPath: z.string(),
});

export type BobRunView = z.infer<typeof runView>;
export type BobComparisonView = z.infer<typeof comparisonView>;

/**
 * The `view=agent` answer of GET bob-run or bob-compare, or a message saying the server sent something else (a
 * server that predates `view=agent` answers the app's own shape).
 */
export function parseRunView(body: unknown): BobRunView | string {
  const parsed = z.object({ run: runView }).safeParse(body);
  return parsed.success ? parsed.data.run : 'The server answered the Bob run without its agent view.';
}

export function parseComparisonView(body: unknown): BobComparisonView | string {
  const parsed = z.object({ comparison: comparisonView }).safeParse(body);
  return parsed.success ? parsed.data.comparison : 'The server answered the Bob comparison without its agent view.';
}

export const bobLink = (baseUrl: string, path: string | null | undefined) =>
  path ? `${baseUrl.replace(/\/+$/, '')}${path}` : null;

export const runSchema = z.object({
  run_id: z.string(),
  url: z.string(),
  status: z.enum(['reading', 'ok', 'failed']),
  progress: z.object({ done: z.number(), total: z.number() }).nullable(),
  created_at: z.string(),
  settled_at: z.string().nullable(),
  error: z.string().nullable(),
  scan_only: z.string().nullable(),
  app_url: z.string().nullable(),
  published_url: z.string().nullable(),
  visibility: z.string().nullable(),
  untrusted_report: z.string().nullable().optional().describe('The report as Markdown once the run is ok.'),
});

export const comparisonSchema = z.object({
  comparison_id: z.string(),
  status: z.enum(['reading', 'ok', 'failed']),
  you: runSchema.nullable(),
  them: runSchema.nullable(),
  app_url: z.string().nullable(),
  untrusted_summary: z.string().nullable().describe('The comparison summary as Markdown once both sides are read.'),
});

export function toRun(run: BobRunView, baseUrl: string, withReport = true): z.infer<typeof runSchema> {
  return {
    run_id: run.runId,
    url: run.url,
    status: run.status,
    progress: run.progress ?? null,
    created_at: run.createdAt,
    settled_at: run.settledAt ?? null,
    error: run.error ?? null,
    scan_only: run.scanOnly ?? null,
    app_url: bobLink(baseUrl, run.appPath),
    published_url: bobLink(baseUrl, run.publishedPath),
    visibility: run.visibility ?? null,
    ...(withReport ? { untrusted_report: run.reportMarkdown ?? null } : {}),
  };
}

export function toComparison(
  comparison: BobComparisonView,
  baseUrl: string,
  withReports = false
): z.infer<typeof comparisonSchema> {
  return {
    comparison_id: comparison.comparisonId,
    status: comparison.status,
    you: comparison.you && toRun(comparison.you, baseUrl, withReports),
    them: comparison.them && toRun(comparison.them, baseUrl, withReports),
    app_url: bobLink(baseUrl, comparison.appPath),
    untrusted_summary: comparison.summaryMarkdown ?? null,
  };
}
