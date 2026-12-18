import { describe, expect, it } from 'vitest';
import { CURSOR_HINT } from '../../results';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const ID = '0123456789abcdef01234567';
const quest = (id: string, reply: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  prompt: `prompt ${id}`,
  reply,
  status: 'done',
  type: 'reply',
  createdAt: '2026-12-01T00:00:00.000Z',
  creditsUsed: 3,
  ...extra,
});

describe('notebooks toolset', () => {
  it('lists the four notebook tools with notebooks:read alone', async () => {
    const client = await connectClient(makeCtx({ scopes: ['notebooks:read'] }));
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['get_artifact', 'list_artifacts', 'read_notebook', 'search_notebooks'])
    );
    expect(names).not.toContain('search_lakes');
  });

  it('registers list_notebooks and search_knowledge_base on stdio only', async () => {
    const names = async (kind: 'stdio' | 'http') =>
      (await (await connectClient(makeCtx({ kind }))).listTools()).tools.map(t => t.name);
    expect(await names('stdio')).toEqual(expect.arrayContaining(['list_notebooks', 'search_knowledge_base']));
    expect(await names('http')).not.toEqual(expect.arrayContaining(['list_notebooks']));
    expect(await names('http')).not.toContain('search_knowledge_base');
    const client = await connectClient(makeCtx({ kind: 'stdio' }));
    const alias = (await client.listTools()).tools.find(t => t.name === 'list_notebooks');
    expect(alias?.description).toMatch(/^Deprecated: use search_notebooks\./);
  });

  it('list_notebooks keeps its old limit and lists recent notebooks', async () => {
    const transport = mockTransport(async () => json(200, { data: [], next_cursor: null }));
    const client = await connectClient(makeCtx({ kind: 'stdio', transport }));
    const res = await client.callTool({ name: 'list_notebooks', arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(transport.call).toHaveBeenCalledWith('listSessions', { query: { limit: 25 } });
  });

  it.each([
    [{ search: 'plan' }, /search is no longer supported/],
    [{ page: 2 }, /page is no longer supported/],
  ])('list_notebooks refuses %o rather than spending credits or returning page 1', async (args, message) => {
    const transport = mockTransport();
    const client = await connectClient(makeCtx({ kind: 'stdio', transport }));
    const res = await client.callTool({ name: 'list_notebooks', arguments: args });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(message);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('search_knowledge_base maps its old arguments onto a search', async () => {
    const transport = mockTransport(async () => json(200, { sessionIds: [], scores: [] }));
    const client = await connectClient(makeCtx({ kind: 'stdio', transport }));
    const res = await client.callTool({
      name: 'search_knowledge_base',
      arguments: { query: 'roadmap', minSimilarity: 0.5 },
    });
    expect(res.isError).toBeFalsy();
    expect(transport.call).toHaveBeenCalledWith('searchSessions', {
      body: { query: 'roadmap', topK: 10, minSimilarity: 0.5 },
    });
  });

  it('search_notebooks refuses min_similarity without a query, before any call', async () => {
    const transport = mockTransport();
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'search_notebooks', arguments: { min_similarity: 0.5 } });
    expect(resultText(res)).toMatch(/pass query too/);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('search_notebooks with no query lists recent notebooks by cursor', async () => {
    const transport = mockTransport(async () =>
      json(200, { data: [{ id: ID, name: 'Plan', lastUpdated: '2026-12-02T00:00:00.000Z' }], next_cursor: 'n' })
    );
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'search_notebooks', arguments: { cursor: 'c' } });
    expect(transport.call).toHaveBeenCalledWith('listSessions', { query: { limit: 20, cursor: 'c' } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        notebooks: [
          {
            id: ID,
            untrusted_name: 'Plan',
            updated_at: '2026-12-02T00:00:00.000Z',
            score: null,
            untrusted_snippet: null,
          },
        ],
        next_cursor: 'n',
      },
    });
  });

  it('search_notebooks with a query runs semantic search with topK = limit', async () => {
    const transport = mockTransport(async () =>
      json(200, {
        sessionIds: [ID],
        count: 1,
        scores: [
          {
            sessionId: ID,
            sessionName: 'Plan',
            maxSimilarity: 0.8,
            matchingMessages: 2,
            bestMatch: { similarity: 0.8, snippet: 'snip' },
          },
        ],
        partial: true,
      })
    );
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'search_notebooks', arguments: { query: 'budget', limit: 5 } });
    expect(transport.call).toHaveBeenCalledWith('searchSessions', { body: { query: 'budget', topK: 5 } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        notebooks: [{ id: ID, untrusted_name: 'Plan', updated_at: null, score: 0.8, untrusted_snippet: 'snip' }],
        next_cursor: null,
        partial: true,
      },
    });
  });

  it('search_notebooks refuses a cursor with a query and maps insufficient credits', async () => {
    const transport = mockTransport(async () => json(422, { error: 'x', errorCode: 'insufficient_credits' }));
    const client = await connectClient(makeCtx({ transport }));
    const withCursor = await client.callTool({ name: 'search_notebooks', arguments: { query: 'x', cursor: 'c' } });
    expect(withCursor.isError).toBe(true);
    expect(transport.call).not.toHaveBeenCalled();
    const broke = await client.callTool({ name: 'search_notebooks', arguments: { query: 'x' } });
    expect(resultText(broke)).toMatch(/Not enough credits.*, or omit query to list recent notebooks\./);
  });

  it('search_notebooks shows the server reason when the key is at its monthly spend cap', async () => {
    const error = 'API key "k" has reached its monthly spend cap of 5 credits.';
    const transport = mockTransport(async () => json(422, { error, errorCode: 'spend_cap_exceeded' }));
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'search_notebooks', arguments: { query: 'x' } });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toContain(error);
    expect(resultText(res)).toContain('Omit query to list recent notebooks.');
    expect(resultText(res)).not.toMatch(/Try again shortly/);
  });

  it('read_notebook sends order=desc, keeps upstream order and returns next_cursor unchanged', async () => {
    const transport = mockTransport(async () =>
      json(200, { data: [quest('q2', 'new'), quest('q1', 'old')], next_cursor: 'older' })
    );
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'read_notebook', arguments: { notebook_id: ID, cursor: 'c1' } });
    expect(transport.call).toHaveBeenCalledWith('listSessionQuests', {
      params: { id: ID },
      query: { limit: 20, cursor: 'c1', order: 'desc' },
    });
    const result = (res.structuredContent as { result: { turns: { id: string }[]; next_cursor: string } }).result;
    expect(result.turns.map(t => t.id)).toEqual(['q2', 'q1']);
    expect(result.next_cursor).toBe('older');
    expect(result.turns[0]).toEqual({
      id: 'q2',
      untrusted_prompt: 'prompt q2',
      prompt_truncated: false,
      prompt_chars: 9,
      untrusted_reply: 'new',
      reply_truncated: false,
      reply_chars: 3,
      status: 'done',
      type: 'reply',
      created_at: '2026-12-01T00:00:00.000Z',
      credits_used: 3,
    });
  });

  it('read_notebook cuts long prompts and flags them', async () => {
    const transport = mockTransport(async () =>
      json(200, { data: [quest('q', 'ok', { prompt: 'p'.repeat(5000) })], next_cursor: null })
    );
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'read_notebook', arguments: { notebook_id: ID, max_reply_chars: 2000 } });
    const [turn] = (
      res.structuredContent as {
        result: { turns: { untrusted_prompt: string; prompt_truncated: boolean; prompt_chars: number }[] };
      }
    ).result.turns;
    expect(turn.untrusted_prompt).toHaveLength(2000);
    expect(turn).toMatchObject({ prompt_truncated: true, prompt_chars: 5000 });
  });

  it('read_notebook truncates long replies', async () => {
    const transport = mockTransport(async () => json(200, { data: [quest('q', 'x'.repeat(5000))], next_cursor: null }));
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'read_notebook', arguments: { notebook_id: ID, max_reply_chars: 2000 } });
    const [turn] = (
      res.structuredContent as {
        result: { turns: { untrusted_reply: string; reply_truncated: boolean; reply_chars: number }[] };
      }
    ).result.turns;
    expect(turn.untrusted_reply).toHaveLength(2000);
    expect(turn).toMatchObject({ reply_truncated: true, reply_chars: 5000 });
  });

  it('read_notebook maps 404 and 422, and refuses a bad id before any call', async () => {
    const statuses = [404, 422];
    const transport = mockTransport(async () => json(statuses.shift()!, { error: 'x' }));
    const client = await connectClient(makeCtx({ transport }));
    expect(resultText(await client.callTool({ name: 'read_notebook', arguments: { notebook_id: ID } }))).toMatch(
      /No notebook/
    );
    expect(
      resultText(await client.callTool({ name: 'read_notebook', arguments: { notebook_id: ID, cursor: 'x' } }))
    ).toBe(CURSOR_HINT);
    const bad = await client.callTool({ name: 'read_notebook', arguments: { notebook_id: '../me' } });
    expect(bad.isError).toBe(true);
    expect(transport.call).toHaveBeenCalledTimes(2);
  });
});
