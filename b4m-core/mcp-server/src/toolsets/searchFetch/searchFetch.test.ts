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
const dailyLimit: TransportResponse = {
  status: 429,
  headers: { 'retry-after': '7200' },
  json: { errorCode: 'api_key_daily_limit_exceeded' },
};
const dailyMessage =
  'This key has reached its daily request limit. It resets in about 2 hours; retrying sooner will not help.';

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
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({
      results: [{ id: 'artifact:art1', title: 'Packing list', url: `${BASE}/artifacts/art1` }],
    });
    expect(res.content).toHaveLength(1);
  });

  it('search fails when notebooks are refused and the artifact search fails', async () => {
    const res = await call(routed({ searchSessions: json(403, {}) }), 'search', { query: 'trip' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/^Search failed with HTTP 500\./);
  });

  const noArtifacts = json(200, { data: [], next_cursor: null });

  it.each([
    [json(422, { errorCode: 'insufficient_credits' }), /Not enough credits for a notebook search/],
    [
      json(422, { errorCode: 'spend_cap_exceeded', error: 'Monthly spend cap reached.' }),
      /^Monthly spend cap reached\.$/,
    ],
    [json(429, {}), /Rate limited/],
  ])('search reports a credits or rate-limit notebook failure when no artifact matches', async (notebooks, message) => {
    const res = await call(routed({ searchSessions: notebooks, searchArtifacts: noArtifacts }), 'search', {
      query: 'trip',
    });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(message);
    expect(resultText(res)).not.toMatch(/omit query/);
  });

  it.each([
    [json(400, { error: 'no embedding credential' }), /^Notebooks are missing.*HTTP 400: no embedding credential\.$/],
    [
      json(500, { error: 'Embedding model not configured. Please contact support.' }),
      /^Notebooks are missing from these results: searching them failed with HTTP 500: Embedding model not configured\. Please contact support\.$/,
    ],
    [json(422, { errorCode: 'insufficient_credits' }), /Notebooks are missing.*Not enough credits/],
    [json(429, {}), /Notebooks are missing.*Rate limited/],
    [json(500, {}), /^Notebooks are missing.*HTTP 500\.$/],
  ])('search keeps artifact matches and notes a failed notebook half', async (notebooks, note) => {
    const res = await call(routed({ ...searchRoutes, searchSessions: notebooks }), 'search', { query: 'trip' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({
      results: [{ id: 'artifact:art1', title: 'Packing list', url: `${BASE}/artifacts/art1` }],
    });
    const content = res.content as { text: string }[];
    expect(content).toHaveLength(2);
    expect(content[0].text).toBe(JSON.stringify(res.structuredContent));
    expect(content[1].text).toMatch(note);
    if (notebooks.status !== 429) expect(content[1].text).not.toMatch(/Try again shortly/);
  });

  it('search answers an empty list with a note when a notebook config error meets no artifact match', async () => {
    const res = await call(routed({ searchSessions: json(400, {}), searchArtifacts: noArtifacts }), 'search', {
      query: 'trip',
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({ results: [] });
    expect((res.content as { text: string }[])[1].text).toMatch(/HTTP 400/);
  });

  it('search keeps notebook matches and notes a failed artifact half', async () => {
    const res = await call(routed({ ...searchRoutes, searchArtifacts: json(500, {}) }), 'search', { query: 'trip' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({
      results: [{ id: `notebook:${NB}`, title: 'Trip plan', url: `${BASE}/notebooks/${NB}` }],
    });
    expect((res.content as { text: string }[])[1].text).toMatch(/Artifacts are missing.*HTTP 500/);
  });

  it('search reports the notebook rate limit when both sources fail', async () => {
    const res = await call(routed({ searchSessions: json(429, {}) }), 'search', { query: 'trip' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/Rate limited/);
  });

  it('search gives the artifact reset time when the notebook search fails with a server error', async () => {
    const res = await call(routed({ searchArtifacts: dailyLimit }), 'search', { query: 'trip' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe(dailyMessage);
  });

  it('search fails when neither source answers', async () => {
    const res = await call(routed({}), 'search', { query: 'trip' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/^Searching notebooks failed with HTTP 500\./);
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

  it('fetch keeps the newest turns of a long notebook', async () => {
    const long = 'x'.repeat(15000);
    const transport = routed({
      getSessionById: json(200, { id: NB, name: 'Long' }),
      listSessionQuests: json(200, {
        data: [
          { prompt: 'newest', reply: long },
          { prompt: 'oldest', reply: long },
        ],
      }),
    });
    const res = await call(transport, 'fetch', { id: `notebook:${NB}` });
    const body = res.structuredContent as { text: string; metadata: { truncated: boolean } };
    expect(body.text).toHaveLength(20000);
    expect(body.text).toContain('User: newest');
    expect(body.text).not.toContain('User: oldest');
    expect(body.text.endsWith(long)).toBe(true);
    expect(body.metadata.truncated).toBe(true);
  });

  it.each([
    ['notebook', { getSessionById: json(403, {}), listSessionQuests: json(403, {}) }, `notebook:${NB}`],
    ['notebook', { getSessionById: json(200, { name: 'x' }), listSessionQuests: json(403, {}) }, `notebook:${NB}`],
    ['notebook', { getSessionById: json(403, {}), listSessionQuests: json(200, { data: [] }) }, `notebook:${NB}`],
    ['artifact', { getArtifact: json(403, {}) }, 'artifact:art1'],
  ])('fetch reports a %s this user cannot read as not found', async (_kind, routes, id) => {
    const res = await call(routed(routes), 'fetch', { id });
    expect(resultText(res)).toMatch(/Nothing with that id/);
  });

  it.each([
    [{ getSessionById: dailyLimit }, `notebook:${NB}`],
    [{ listSessionQuests: dailyLimit }, `notebook:${NB}`],
    [{ getArtifact: dailyLimit }, 'artifact:art1'],
  ])('fetch gives the reset time when %j is refused', async (routes, id) => {
    const res = await call(routed(routes), 'fetch', { id });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe(dailyMessage);
  });

  it.each([
    [{ getSessionById: json(502, {}) }, `notebook:${NB}`, 'Reading the notebook failed with HTTP 502.'],
    [
      { getSessionById: json(200, {}), listSessionQuests: json(503, {}) },
      `notebook:${NB}`,
      'Reading the notebook failed with HTTP 503.',
    ],
    [{ getArtifact: json(502, {}) }, 'artifact:art1', 'Reading the artifact failed with HTTP 502.'],
  ])('fetch keeps the ordinary error text for %j', async (routes, id, message) => {
    const res = await call(routed(routes), 'fetch', { id });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe(message);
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

  it.each(['lake:x:y', 'notebook:not-an-id', 'artifact:search', 'artifact:', `artifact:${'a'.repeat(201)}`, NB])(
    'fetch refuses id %s',
    async id => {
      const transport = routed(searchRoutes);
      const res = await call(transport, 'fetch', { id });
      expect(res.isError).toBe(true);
      expect(transport.call).not.toHaveBeenCalled();
    }
  );
});
