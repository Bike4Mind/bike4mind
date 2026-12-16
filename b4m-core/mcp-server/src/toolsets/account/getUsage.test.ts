import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import { USAGE_MAX_PAGES } from './getUsage';

const call = async (transport: ReturnType<typeof mockTransport>, args: Record<string, unknown> = {}) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name: 'get_usage', arguments: args });
const row = (credits: number, source: string | undefined, createdAt: string) => ({
  id: 'x',
  type: 'text_generation_usage',
  credits,
  ...(source ? { source } : {}),
  createdAt,
});

describe('get_usage', () => {
  it('pages deducted transactions and sums them by source and UTC day', async () => {
    const transport = mockTransport(async (_op, req) =>
      req?.query?.cursor
        ? json(200, { data: [row(-5, undefined, '2026-12-14T09:00:00.000Z')], next_cursor: null })
        : json(200, {
            data: [row(-10, 'mcp', '2026-12-15T23:59:00.000Z'), row(-2, 'web', '2026-12-15T01:00:00.000Z')],
            next_cursor: 'c2',
          })
    );
    const res = await call(transport, { days: 7 });
    expect(transport.call).toHaveBeenCalledWith('listCreditTransactions', {
      query: { days: 7, type: 'deducted', limit: 100, cursor: undefined },
      signal: undefined,
    });
    expect(transport.call).toHaveBeenCalledTimes(2);
    const result = (res.structuredContent as { result: Record<string, unknown> }).result;
    expect(result).toMatchObject({
      window_days: 7,
      total_credits: 17,
      by_source: { mcp: 10, web: 2, unknown: 5, api: 0 },
      transactions_counted: 3,
      truncated: false,
    });
    expect((result.by_day as { date: string; credits: number }[]).map(d => [d.date, d.credits])).toEqual([
      ['2026-12-15', 12],
      ['2026-12-14', 5],
    ]);
  });

  it(`stops at ${USAGE_MAX_PAGES} pages and marks the answer truncated`, async () => {
    const transport = mockTransport(async () =>
      json(200, { data: [row(-1, 'api', '2026-12-15T00:00:00.000Z')], next_cursor: 'more' })
    );
    const result = ((await call(transport)).structuredContent as { result: Record<string, unknown> }).result;
    expect(transport.call).toHaveBeenCalledTimes(USAGE_MAX_PAGES);
    expect(result).toMatchObject({ truncated: true, transactions_counted: USAGE_MAX_PAGES });
  });

  it('names the scope on a refusal', async () => {
    const res = await call(
      mockTransport(async () => json(403, { error: 'Missing scope', required_scopes: ['me:read'] }))
    );
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/me:read/);
  });
});
