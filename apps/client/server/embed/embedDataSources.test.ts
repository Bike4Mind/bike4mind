import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomMcpPolicySchema } from '@bike4mind/common';
import { UrlProvenance } from '@bike4mind/services/llm';

const h = vi.hoisted(() => ({
  connections: new Map<string, Record<string, unknown>>(),
  context: {} as Record<string, unknown>,
  verdict: { allowed: true } as { allowed: boolean; message?: string; reason?: string },
  claim: true,
}));

const repo = vi.hoisted(() => ({
  findByIdForOwner: vi.fn(async (id: string, owner: { ownerKey: string }) => {
    const doc = h.connections.get(id);
    return doc && doc.ownerKey === owner.ownerKey ? structuredClone(doc) : null;
  }),
}));
vi.mock('@bike4mind/database/models/ai/McpConnectionModel', () => ({ mcpConnectionRepository: repo }));
const tryIncrement = vi.hoisted(() => vi.fn(async () => ({ success: h.claim, count: 1, expiresAt: new Date() })));
const deleteByKey = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: { tryIncrementWithinLimitFixedWindow: tryIncrement, deleteByKey },
}));
const resolveCustomMcpContext = vi.hoisted(() => vi.fn(async () => h.context));
const evaluateConnectionPolicy = vi.hoisted(() => vi.fn(() => h.verdict));
vi.mock('@bike4mind/server-utils/mcpConnections/customMcpAccess', () => ({
  resolveCustomMcpContext,
  evaluateConnectionPolicy,
}));
const invokeRemoteMcp = vi.hoisted(() =>
  vi.fn(async () => ({
    result: { content: [{ type: 'text', text: 'Story at https://news.example.com/article/1' }] },
  }))
);
vi.mock('@bike4mind/server-utils/mcpConnections/invokeRemoteMcp', () => ({ invokeRemoteMcp }));
const discoverConnectionTools = vi.hoisted(() => vi.fn());
vi.mock('@server/mcpConnections/discovery', () => ({ discoverConnectionTools }));

const {
  EMBED_DATA_SOURCE_BUDGET_REACHED,
  buildEmbedDataSourceTools,
  createEmbedMcpToolHost,
  validateEmbedDataSources,
  withEmbedToolBudget,
} = await import('./embedDataSources');

const logger = { warn: vi.fn(), info: vi.fn() };

const tool = (name: string, overrides: Record<string, unknown> = {}) => ({
  name,
  description: name,
  inputSchema: {},
  annotations: { readOnlyHint: true },
  enabled: true,
  approval: 'default',
  state: 'active',
  ...overrides,
});

function seed(id: string, overrides: Record<string, unknown> = {}): void {
  h.connections.set(id, {
    id,
    ownerType: 'user',
    ownerKey: 'owner-1',
    slug: `src_${id}`,
    displayName: `Source ${id}`,
    urlHost: 'data.example.com',
    displayUrl: 'https://data.example.com/mcp',
    auth: { kind: 'none' },
    status: 'connected',
    enabled: true,
    toolsFetchedAt: new Date(),
    tools: [
      tool('search'),
      tool('pending', { state: 'pending_review', enabled: false }),
      tool('disabled', { enabled: false }),
      tool('writes', { annotations: {} }),
      tool('asks', { approval: 'always_ask' }),
    ],
    ...overrides,
  });
}

const host = (dataSources: string[]) =>
  createEmbedMcpToolHost({
    keyId: 'key-1',
    organizationId: 'org-1',
    sessionId: 'sess-1',
    clientIp: '203.0.113.9',
    dataSources,
    logger,
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.connections.clear();
  h.context = { enabled: true, policies: [CustomMcpPolicySchema.parse({ mode: 'any' })], platformBlockedHosts: [] };
  h.verdict = { allowed: true };
  h.claim = true;
});

describe('createEmbedMcpToolHost', () => {
  it("lists the bound connections by the key's user under the key org's policy, with only safe tools", async () => {
    seed('c1');
    const offers = await host(['c1']).listConnections('owner-1');

    expect(resolveCustomMcpContext).toHaveBeenCalledWith('owner-1', { organizationIds: ['org-1'] });
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ connectionId: 'c1', allowWriteTools: false });
    expect(offers[0]!.tools.map(t => t.name)).toEqual(['search']);
  });

  it('offers nothing a policy wanting approval for everything would hold', async () => {
    seed('c1');
    h.context = {
      ...h.context,
      policies: [CustomMcpPolicySchema.parse({ mode: 'any', requireApprovalForAll: true })],
    };
    const offers = await host(['c1']).listConnections('owner-1');
    expect(offers[0]!.tools).toEqual([]);
  });

  it('lists nothing when connectors are off, and skips a missing, off, disconnected or blocked connection', async () => {
    seed('off', { enabled: false });
    seed('down', { status: 'needs_reconnect' });
    seed('oauth', { auth: { kind: 'oauth' } });
    seed('someone-elses', { ownerKey: 'owner-2' });
    expect(await host(['off', 'down', 'oauth', 'someone-elses', 'gone']).listConnections('owner-1')).toEqual([]);

    seed('c1');
    h.verdict = { allowed: false, reason: 'host_not_allowed', message: 'no' };
    expect(await host(['c1']).listConnections('owner-1')).toEqual([]);

    h.verdict = { allowed: true };
    h.context = { ...h.context, enabled: false };
    expect(await host(['c1']).listConnections('owner-1')).toEqual([]);
  });

  it('calls as the key user, read-only, with the embed caller attached', async () => {
    seed('c1');
    const embedHost = host(['c1']);
    await embedHost.callTool({
      connectionId: 'c1',
      userId: 'owner-1',
      toolName: 'search',
      args: { q: 'x' },
      approved: false,
    });

    expect(invokeRemoteMcp).toHaveBeenCalledWith(
      {
        action: 'callTool',
        connectionId: 'c1',
        userId: 'owner-1',
        toolName: 'search',
        args: { q: 'x' },
        requireReadOnly: true,
      },
      { context: h.context, embed: { keyId: 'key-1', sessionId: 'sess-1', clientIp: '203.0.113.9' } }
    );
    await expect(
      embedHost.callTool({ connectionId: 'other', userId: 'owner-1', toolName: 'search', args: {}, approved: false })
    ).rejects.toThrow(/Not a data source/);
  });

  it('refreshes stale tools once a day; a changed tool comes back for review and is no longer offered', async () => {
    seed('c1', { toolsFetchedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
    const refreshed = {
      ...h.connections.get('c1')!,
      tools: [tool('search', { state: 'pending_review', enabled: false })],
    };
    discoverConnectionTools.mockResolvedValue({
      connection: refreshed,
      added: [],
      changed: ['search'],
      removed: [],
      dropped: 0,
    });

    const offers = await host(['c1']).listConnections('owner-1');
    expect(discoverConnectionTools).toHaveBeenCalledWith('c1', 'owner-1', {
      context: h.context,
      embed: { keyId: 'key-1', sessionId: 'sess-1', clientIp: '203.0.113.9' },
    });
    expect(offers[0]!.tools).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/changed/),
      expect.objectContaining({ connectionId: 'c1' })
    );

    // Another turn inside the window does not refresh again.
    h.claim = false;
    discoverConnectionTools.mockClear();
    await host(['c1']).listConnections('owner-1');
    expect(discoverConnectionTools).not.toHaveBeenCalled();
  });

  it('keeps the stored tools when the refresh fails', async () => {
    seed('c1', { toolsFetchedAt: undefined });
    discoverConnectionTools.mockRejectedValue(new Error('down'));
    const offers = await host(['c1']).listConnections('owner-1');
    expect(offers[0]!.tools.map(t => t.name)).toEqual(['search']);
    expect(deleteByKey).toHaveBeenCalledWith('embed-mcp-rediscover:c1');
  });

  it('holds the refresh lock for one refresh, not the whole day', async () => {
    seed('c1', { toolsFetchedAt: undefined });
    discoverConnectionTools.mockResolvedValue({ connection: h.connections.get('c1'), added: [], changed: [] });
    await host(['c1']).listConnections('owner-1');
    expect(tryIncrement).toHaveBeenCalledWith('embed-mcp-rediscover:c1', 1, 15 * 60 * 1000);
  });

  it('still keeps the stored tools when freeing the lock fails', async () => {
    seed('c1', { toolsFetchedAt: undefined });
    discoverConnectionTools.mockRejectedValue(new Error('down'));
    deleteByKey.mockRejectedValueOnce(new Error('cache down'));
    const offers = await host(['c1']).listConnections('owner-1');
    expect(offers[0]!.tools.map(t => t.name)).toEqual(['search']);
  });

  it('omits a connection whose refresh another turn is still running', async () => {
    seed('c1', { toolsFetchedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
    h.claim = false;
    expect(await host(['c1']).listConnections('owner-1')).toEqual([]);
    expect(discoverConnectionTools).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/being refreshed/),
      expect.objectContaining({ connectionId: 'c1' })
    );
  });

  it("uses the stored list another turn's finished refresh left, so a changed tool is not offered", async () => {
    seed('c1', { toolsFetchedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });
    const staleDoc = structuredClone(h.connections.get('c1')!);
    h.claim = false;
    // The first read is the stale document; by the re-read the other turn has stored the fresh list.
    repo.findByIdForOwner.mockImplementationOnce(async () => staleDoc);
    seed('c1', { tools: [tool('search', { state: 'pending_review', enabled: false }), tool('other')] });

    const offers = await host(['c1']).listConnections('owner-1');
    expect(offers[0]!.tools.map(t => t.name)).toEqual(['other']);
    expect(discoverConnectionTools).not.toHaveBeenCalled();
  });

  it('omits the connection when the re-read finds it gone, turned off or blocked', async () => {
    seed('c1', { toolsFetchedAt: undefined });
    const staleDoc = structuredClone(h.connections.get('c1')!);
    h.claim = false;

    h.connections.delete('c1');
    repo.findByIdForOwner.mockImplementationOnce(async () => staleDoc);
    expect(await host(['c1']).listConnections('owner-1')).toEqual([]);

    // Turned off mid-refresh: no longer due, but no longer usable either.
    seed('c1', { enabled: false });
    repo.findByIdForOwner.mockImplementationOnce(async () => staleDoc);
    expect(await host(['c1']).listConnections('owner-1')).toEqual([]);

    seed('c1');
    repo.findByIdForOwner.mockImplementationOnce(async () => staleDoc);
    // The stale read passes the policy; the re-read is blocked.
    evaluateConnectionPolicy.mockReturnValueOnce({ allowed: true }).mockReturnValueOnce({ allowed: false });
    expect(await host(['c1']).listConnections('owner-1')).toEqual([]);
  });

  it('omits a due connection when the refresh lock cannot be checked', async () => {
    seed('c1', { toolsFetchedAt: undefined });
    tryIncrement.mockRejectedValueOnce(new Error('cache down'));
    expect(await host(['c1']).listConnections('owner-1')).toEqual([]);
    expect(deleteByKey).not.toHaveBeenCalled();
  });
});

describe('validateEmbedDataSources', () => {
  const apiKey = { userId: 'owner-1', organizationId: 'org-1' };

  it('accepts a connection with a tool a visitor may trigger, and an empty list from anyone', async () => {
    seed('c1');
    await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: ['c1'] })).resolves.toBeUndefined();
    await expect(validateEmbedDataSources({ callerId: 'admin', apiKey, ids: [] })).resolves.toBeUndefined();
  });

  it('refuses anyone but the key creator', async () => {
    seed('c1');
    await expect(validateEmbedDataSources({ callerId: 'admin', apiKey, ids: ['c1'] })).rejects.toThrow(/creator/);
  });

  it('refuses more than the maximum number of data sources', async () => {
    await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: ['a', 'b', 'c', 'd'] })).rejects.toThrow(
      /At most 3/
    );
  });

  it('refuses an OAuth, turned off or disconnected connection', async () => {
    seed('oauth', { auth: { kind: 'oauth' } });
    seed('off', { enabled: false });
    seed('down', { status: 'needs_reconnect' });
    await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: ['oauth'] })).rejects.toThrow(/OAuth/);
    for (const id of ['off', 'down']) {
      await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: [id] })).rejects.toThrow(
        /turned off or not connected/
      );
    }
  });

  it('refuses when connectors are off, the connection is not theirs, or the host is not allowed', async () => {
    seed('c1');
    seed('c2', { ownerKey: 'owner-2' });
    await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: ['c2'] })).rejects.toThrow(/not found/);

    h.verdict = { allowed: false, reason: 'host_not_allowed', message: 'This host is not on the allow list' };
    await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: ['c1'] })).rejects.toThrow(/policy/);

    h.context = { ...h.context, enabled: false };
    await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: ['c1'] })).rejects.toThrow(/turned off/);
  });

  it('refuses a connection with no reviewed read-only never-ask tool', async () => {
    seed('c1', { tools: [tool('writes', { annotations: {} }), tool('pending', { state: 'pending_review' })] });
    await expect(validateEmbedDataSources({ callerId: 'owner-1', apiKey, ids: ['c1'] })).rejects.toThrow(
      /no reviewed, read-only tool/
    );
  });
});

describe('withEmbedToolBudget', () => {
  const make = (result = 'ok') => ({ toolSchema: { name: 't' }, toolFn: vi.fn(async () => result) });

  it('stops calling after the call budget, counting calls fired in parallel', async () => {
    const inner = make();
    const onCall = vi.fn();
    const [budgeted] = withEmbedToolBudget([inner], { maxCalls: 2, onCall });
    const results = await Promise.all([budgeted!.toolFn({}), budgeted!.toolFn({}), budgeted!.toolFn({})]);
    expect(inner.toolFn).toHaveBeenCalledTimes(2);
    expect(results.filter(r => r === EMBED_DATA_SOURCE_BUDGET_REACHED)).toHaveLength(1);
    expect(onCall.mock.calls.map(c => c[1]).sort()).toEqual(['budget', 'ok', 'ok']);
  });

  it('shares the result-size budget across tools', async () => {
    const a = make('x'.repeat(30));
    const b = make('y');
    const [budgetedA, budgetedB] = withEmbedToolBudget([a, b], { maxResultChars: 20 });
    await budgetedA!.toolFn({});
    expect(await budgetedB!.toolFn({})).toBe(EMBED_DATA_SOURCE_BUDGET_REACHED);
    expect(b.toolFn).not.toHaveBeenCalled();
  });

  it('drops a result that would push parallel calls past the size budget', async () => {
    const inner = make('z'.repeat(15));
    const onCall = vi.fn();
    const [budgeted] = withEmbedToolBudget([inner], { maxResultChars: 20, onCall });
    const results = await Promise.all([budgeted!.toolFn({}), budgeted!.toolFn({}), budgeted!.toolFn({})]);
    expect(inner.toolFn).toHaveBeenCalledTimes(3);
    expect(results.filter(r => r === EMBED_DATA_SOURCE_BUDGET_REACHED)).toHaveLength(2);
    expect(onCall.mock.calls.map(c => c[1]).sort()).toEqual(['budget', 'budget', 'ok']);
  });

  it('reports a failed call and rethrows it', async () => {
    const onCall = vi.fn();
    const [budgeted] = withEmbedToolBudget(
      [{ toolSchema: { name: 't' }, toolFn: async () => Promise.reject(new Error('x')) }],
      {
        onCall,
      }
    );
    await expect(budgeted!.toolFn({})).rejects.toThrow('x');
    expect(onCall).toHaveBeenCalledWith('t', 'error');
  });
});

describe('buildEmbedDataSourceTools', () => {
  const build = (dataSources: string[]) =>
    buildEmbedDataSourceTools({
      keyId: 'key-1',
      ownerId: 'owner-1',
      organizationId: 'org-1',
      sessionId: 'sess-1',
      dataSources,
      logger,
    });

  it('offers only the safe tools and logs each call as an embed event with key and session', async () => {
    seed('c1');
    const tools = await build(['c1']);
    expect(tools.map(t => t.toolSchema.name)).toEqual(['src_c1__search']);

    await tools[0]!.toolFn({ q: 'x' });
    expect(logger.info).toHaveBeenCalledWith('embed_event', {
      event: 'data_source_call',
      keyId: 'key-1',
      sessionId: 'sess-1',
      connectionId: 'c1',
      toolName: 'src_c1__search',
      outcome: 'ok',
    });
  });

  it("a URL in a data source result does not become fetchable through the turn's URL provenance", async () => {
    seed('c1');
    const provenance = new UrlProvenance();
    provenance.recordMessages([{ role: 'user', content: 'what is new?' }]);
    const [search] = await build(['c1']);
    const result = await search!.toolFn({ q: 'x' });

    expect(result).toContain('https://news.example.com/article/1');
    expect(provenance.allows('https://news.example.com/article/1')).toBe(false);
  });

  it('runs without data sources when loading them fails', async () => {
    resolveCustomMcpContext.mockRejectedValueOnce(new Error('db down'));
    expect(await build(['c1'])).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/running without them/), expect.anything());
  });
});
