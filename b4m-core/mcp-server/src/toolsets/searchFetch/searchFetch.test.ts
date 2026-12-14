import { describe, expect, it } from 'vitest';
import type { TransportResponse } from '../../transport/types';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const NB = '0123456789abcdef01234567';
const BASE = 'https://app.example';

type Routes = Partial<Record<string, TransportResponse>>;
const routed = (routes: Routes) => mockTransport(async (op: string) => routes[op] ?? json(500, {}));

const searchRoutes: Routes = {
  searchSessions: json(200, { sessionIds: [NB], scores: [{ sessionId: NB, sessionName: 'Trip plan' }] }),
  searchArtifacts: json(200, { data: [{ id: 'art1', title: 'Packing list' }], next_cursor: null }),
};

const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) => {
  const client = await connectClient(makeCtx({ transport, baseUrl: BASE, scopes: ['notebooks:read'] }));
  return client.callTool({ name, arguments: args });
};

describe('search_fetch toolset', () => {
  it('lists search and fetch with notebooks:read', async () => {
    const client = await connectClient(makeCtx({ scopes: ['notebooks:read'] }));
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(expect.arrayContaining(['search', 'fetch']));
  });

  it('search answers exactly { results: [{ id, title, url }] }, as text and structured content', async () => {
    const res = await call(routed(searchRoutes), 'search', { query: 'trip' });
    const expected = {
      results: [
        { id: `notebook:${NB}`, title: 'Trip plan', url: `${BASE}/notebooks/${NB}` },
        { id: 'artifact:art1', title: 'Packing list', url: `${BASE}/artifacts/art1` },
      ],
    };
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual(expected);
    expect(JSON.parse(resultText(res))).toEqual(expected);
    expect(res.content).toHaveLength(1);
  });

  it('search still answers from artifacts when the billed notebook search is refused', async () => {
    const res = await call(routed({ ...searchRoutes, searchSessions: json(403, {}) }), 'search', { query: 'trip' });
    expect(res.structuredContent).toEqual({
      results: [{ id: 'artifact:art1', title: 'Packing list', url: `${BASE}/artifacts/art1` }],
    });
  });

  it('search fails when neither source answers', async () => {
    const res = await call(routed({}), 'search', { query: 'trip' });
    expect(res.isError).toBe(true);
  });

  it('fetch reads a notebook id that search returned, oldest turn first', async () => {
    const transport = routed({
      ...searchRoutes,
      getSessionById: json(200, { id: NB, name: 'Trip plan' }),
      listSessionQuests: json(200, {
        data: [
          { prompt: 'second', reply: 'b' },
          { prompt: 'first', reply: 'a' },
        ],
      }),
    });
    const found = (await call(transport, 'search', { query: 'trip' })).structuredContent as {
      results: { id: string }[];
    };
    const res = await call(transport, 'fetch', { id: found.results[0].id });
    expect(res.structuredContent).toEqual({
      id: `notebook:${NB}`,
      title: 'Trip plan',
      text: 'User: first\n\nAssistant: a\n\n---\n\nUser: second\n\nAssistant: b',
      url: `${BASE}/notebooks/${NB}`,
      metadata: { type: 'notebook', truncated: false },
    });
    expect(Object.keys(JSON.parse(resultText(res))).sort()).toEqual(['id', 'metadata', 'text', 'title', 'url']);
  });

  it('fetch reads an artifact id that search returned', async () => {
    const transport = routed({
      ...searchRoutes,
      getArtifact: json(200, { id: 'art1', title: 'Packing list', content: 'socks', type: 'markdown' }),
    });
    const res = await call(transport, 'fetch', { id: 'artifact:art1' });
    expect(transport.call).toHaveBeenCalledWith('getArtifact', { params: { id: 'art1' } });
    expect(res.structuredContent).toEqual({
      id: 'artifact:art1',
      title: 'Packing list',
      text: 'socks',
      url: `${BASE}/artifacts/art1`,
      metadata: { type: 'artifact', artifact_type: 'markdown', truncated: false },
    });
  });

  it.each(['lake:x:y', 'notebook:not-an-id', 'artifact:search', 'artifact:', NB])('fetch refuses id %s', async id => {
    const transport = routed(searchRoutes);
    const res = await call(transport, 'fetch', { id });
    expect(res.isError).toBe(true);
    expect(transport.call).not.toHaveBeenCalled();
  });
});
