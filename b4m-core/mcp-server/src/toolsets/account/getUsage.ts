import { ApiKeyScope, COMPLETION_SOURCES } from '@bike4mind/common';
import { z } from 'zod';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import { httpFailure, nextCursor } from '../http';

const SCOPE = ApiKeyScope.ME_READ;
const CANCELLED_NOTE = 'The read was cancelled before every page was counted.';
/** Pages of 100 rows read per call: 2,000 transactions. A busier window comes back `truncated`. */
export const USAGE_MAX_PAGES = 20;
const SOURCES = [...COMPLETION_SOURCES, 'unknown'] as const;
type Source = (typeof SOURCES)[number];
type BySource = Record<Source, number>;

const bySourceSchema = z.object(Object.fromEntries(SOURCES.map(s => [s, z.number()])) as Record<Source, z.ZodNumber>);
const zero = (): BySource => Object.fromEntries(SOURCES.map(s => [s, 0])) as BySource;
const toSource = (v: unknown): Source => ((SOURCES as readonly unknown[]).includes(v) ? (v as Source) : 'unknown');

export const getUsage = defineTool({
  name: 'get_usage',
  title: 'Get credit usage',
  description:
    'Credits spent over the last days (default 30), by UTC day and by source: web, cli, desktop, mcp, api, agent, ' +
    'system, or unknown for rows that record none. Spend is grouped by the source stored on each ledger row; chat turns ' +
    'sent with send_message are recorded as web. Covers the personal ledger only, not organization pools. ' +
    `Reads up to ${USAGE_MAX_PAGES * 100} transactions. truncated is true when the totals miss some: there were ` +
    'more, or the read stopped early, and then note says which.',
  toolset: 'account',
  scope: SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    days: z.number().int().min(1).max(365).default(30).describe('How many days back to count.'),
  },
  outputSchema: envelope(
    z.object({
      window_days: z.number(),
      total_credits: z.number(),
      by_source: bySourceSchema,
      by_day: z
        .array(
          z.object({ date: z.string().describe('YYYY-MM-DD, UTC.'), credits: z.number(), by_source: bySourceSchema })
        )
        .describe('Days with spend, newest first.'),
      transactions_counted: z.number(),
      truncated: z.boolean(),
      note: z.string().optional().describe('Why the totals are partial, when truncated.'),
    })
  ),
  async handler({ days }, ctx) {
    const total = zero();
    const perDay = new Map<string, BySource>();
    let counted = 0;
    let cursor: string | undefined;
    let note: string | undefined;
    for (let page = 0; ; page++) {
      if (page === USAGE_MAX_PAGES) {
        note = `More than ${USAGE_MAX_PAGES * 100} transactions in the window; ask for fewer days.`;
        break;
      }
      if (ctx.signal?.aborted) {
        note = CANCELLED_NOTE;
        break;
      }
      let res;
      try {
        res = await ctx.transport.call('listCreditTransactions', {
          query: { days, type: 'deducted', limit: 100, cursor },
          signal: ctx.signal,
        });
      } catch (error) {
        if (page === 0) throw error;
        note = ctx.signal?.aborted
          ? CANCELLED_NOTE
          : `A later page could not be read (${error instanceof Error ? error.message : String(error)}).`;
        break;
      }
      if (res.status !== 200) {
        if (page === 0) return fail(httpFailure(res, 'Reading credit transactions', SCOPE));
        note = `A later page was refused: ${httpFailure(res, 'Reading credit transactions', SCOPE)}`;
        break;
      }
      const body = (res.json ?? {}) as { data?: Record<string, unknown>[]; next_cursor?: unknown };
      for (const row of body.data ?? []) {
        if (typeof row.credits !== 'number') continue;
        // Deducted rows are negative; usage is reported as a positive spend.
        const spent = -row.credits;
        const source = toSource(row.source);
        const date = typeof row.createdAt === 'string' ? row.createdAt.slice(0, 10) : 'unknown';
        const day = perDay.get(date) ?? zero();
        day[source] += spent;
        perDay.set(date, day);
        total[source] += spent;
        counted++;
      }
      cursor = nextCursor(body) ?? undefined;
      if (!cursor) break;
    }
    const sum = (b: BySource) => SOURCES.reduce((n, s) => n + b[s], 0);
    return ok({
      window_days: days,
      total_credits: sum(total),
      by_source: total,
      by_day: [...perDay.entries()]
        .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
        .map(([date, bySource]) => ({ date, credits: sum(bySource), by_source: bySource })),
      transactions_counted: counted,
      truncated: note !== undefined,
      ...(note !== undefined && { note }),
    });
  },
});
