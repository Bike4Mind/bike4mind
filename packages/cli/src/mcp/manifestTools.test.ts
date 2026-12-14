import { describe, it, expect, vi, afterEach } from 'vitest';
import { AxiosError, type AxiosResponse } from 'axios';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PremiumMcpTool } from '@bike4mind/common';
import { registerManifestTools } from './manifestTools';
import { B4mApiClient } from './b4mApiClient';
import { buildStdioMcpServer } from './server';
import { stubCaller } from '../test-utils/mcpSurface';

const lookup = {
  name: 'example_lookup',
  title: 'Look up an example',
  description: 'Fetch one example record.',
  method: 'GET',
  path: '/api/premium-example/items/{itemId}',
  requiredScopes: ['example:read'],
  params: [
    { name: 'itemId', type: 'string', description: 'Item id', required: true, in: 'path' },
    { name: 'kind', type: 'enum', enum: ['a', 'b'], description: 'Kind', required: false, in: 'query' },
    { name: 'limit', type: 'number', description: 'Max rows', required: false, in: 'query' },
  ],
};

const create = {
  name: 'example_create',
  title: 'Create an example',
  description: 'Create one example record.',
  method: 'POST',
  path: '/api/premium-example/items',
  requiredScopes: ['example:write', 'example:read'],
  requiredEntitlement: 'example:pro',
  params: [
    { name: 'label', type: 'string', description: 'Label', required: true, in: 'body' },
    { name: 'active', type: 'boolean', description: 'Active flag', required: false, in: 'body' },
    { name: 'extra', type: 'object', description: 'Extra data', required: false, in: 'body' },
  ],
};

const update = {
  name: 'example_update',
  title: 'Update an example',
  description: 'Patch one example record.',
  method: 'PATCH',
  path: '/api/premium-example/items/{itemId}',
  requiredScopes: ['example:write'],
  params: [
    { name: 'itemId', type: 'string', description: 'Item id', required: true, in: 'path' },
    { name: 'label', type: 'string', description: 'Label', required: false, in: 'body' },
  ],
};

type Fake = {
  baseURL: string;
  getToolManifest: ReturnType<typeof vi.fn>;
  callManifestRoute: ReturnType<typeof vi.fn>;
};

const fakeClient = (manifest: () => Promise<unknown>): Fake => ({
  baseURL: 'http://localhost:3000',
  getToolManifest: vi.fn(manifest),
  callManifestRoute: vi.fn(async () => ({ ok: true })),
});

async function register(client: Fake, preregister?: (server: McpServer) => void) {
  const server = new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {} } });
  // A server with no tools answers tools/list with method-not-found, so one always exists.
  server.registerTool('builtin_probe', { description: 'probe' }, () => ({ content: [] }));
  preregister?.(server);
  await registerManifestTools(server, client as unknown as B4mApiClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  return mcp;
}

const names = async (mcp: Client) =>
  (await mcp.listTools()).tools.map(t => t.name).filter(name => name !== 'builtin_probe');

describe('registerManifestTools', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('registers each entry with its title, description and a schema built from its params', async () => {
    const mcp = await register(fakeClient(async () => ({ tools: [lookup, create] })));
    const { tools } = await mcp.listTools();
    const listed = tools.filter(t => t.name !== 'builtin_probe');
    expect(listed.map(t => t.name)).toEqual(['example_lookup', 'example_create']);

    const found = listed[0];
    expect(found.title).toBe('Look up an example');
    expect(found.description).toBe('Fetch one example record.');
    const props = found.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(found.inputSchema.required).toEqual(['itemId']);
    expect(props.kind.enum).toEqual(['a', 'b']);
    expect(props.limit.type).toBe('number');
    expect(props.itemId.description).toBe('Item id');

    const created = listed[1].inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(listed[1].inputSchema.required).toEqual(['label']);
    expect(created.active.type).toBe('boolean');
    expect(created.extra.type).toBe('object');
  });

  it('puts path params in the encoded path and the rest in the query string', async () => {
    const client = fakeClient(async () => ({ tools: [lookup] }));
    const mcp = await register(client);
    const result = await mcp.callTool({
      name: 'example_lookup',
      arguments: { itemId: 'a/b c?', kind: 'a', limit: 5 },
    });

    expect(client.callManifestRoute).toHaveBeenCalledWith('GET', '/api/premium-example/items/a%2Fb%20c%3F', {
      query: { kind: 'a', limit: 5 },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ ok: true });
  });

  it.each([['..'], ['.'], ['']])('refuses the path value %j and makes no request', async value => {
    const client = fakeClient(async () => ({ tools: [lookup] }));
    const mcp = await register(client);
    const result = await mcp.callTool({ name: 'example_lookup', arguments: { itemId: value } });

    expect(result.isError).toBe(true);
    expect(client.callManifestRoute).not.toHaveBeenCalled();
  });

  it('refuses a request whose resolved path leaves the prefix', async () => {
    const hostile = { ...lookup, path: '/api/premium-example/{itemId}', params: [lookup.params[0]] };
    const client = fakeClient(async () => ({ tools: [{ ...hostile, path: '/api/premium-example/{itemId}/..' }] }));
    const mcp = await register(client);
    const result = await mcp.callTool({ name: 'example_lookup', arguments: { itemId: 'x' } });

    expect(result.isError).toBe(true);
    expect(client.callManifestRoute).not.toHaveBeenCalled();
  });

  it('replaces a repeated placeholder everywhere', async () => {
    const twice = { ...lookup, path: '/api/premium-example/{itemId}/copy/{itemId}', params: [lookup.params[0]] };
    const client = fakeClient(async () => ({ tools: [twice] }));
    const mcp = await register(client);
    await mcp.callTool({ name: 'example_lookup', arguments: { itemId: '7' } });

    expect(client.callManifestRoute).toHaveBeenCalledWith('GET', '/api/premium-example/7/copy/7', { query: {} });
  });

  it('sends body params as the JSON body of a POST and leaves out the ones not given', async () => {
    const client = fakeClient(async () => ({ tools: [create] }));
    const mcp = await register(client);
    await mcp.callTool({ name: 'example_create', arguments: { label: 'x', extra: { n: 1 } } });

    expect(client.callManifestRoute).toHaveBeenCalledWith('POST', '/api/premium-example/items', {
      query: {},
      body: { label: 'x', extra: { n: 1 } },
    });
  });

  it('splits a PATCH into path and body', async () => {
    const client = fakeClient(async () => ({ tools: [update] }));
    const mcp = await register(client);
    await mcp.callTool({ name: 'example_update', arguments: { itemId: '7', label: 'y' } });

    expect(client.callManifestRoute).toHaveBeenCalledWith('PATCH', '/api/premium-example/items/7', {
      query: {},
      body: { label: 'y' },
    });
  });

  it('rejects arguments that break the schema without calling the route', async () => {
    const client = fakeClient(async () => ({ tools: [lookup] }));
    const mcp = await register(client);
    const result = await mcp.callTool({ name: 'example_lookup', arguments: { itemId: '1', kind: 'z' } });

    expect(result.isError).toBe(true);
    expect(client.callManifestRoute).not.toHaveBeenCalled();
  });

  it('maps an API error and names the scopes the entry accepts', async () => {
    const client = fakeClient(async () => ({ tools: [create] }));
    client.callManifestRoute.mockRejectedValue(
      new AxiosError('Forbidden', '403', undefined, undefined, { status: 403, data: {} } as AxiosResponse)
    );
    const mcp = await register(client);
    const result = await mcp.callTool({ name: 'example_create', arguments: { label: 'x' } });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('recommended scope: example:write or example:read');
  });

  it('skips an entry whose name is already registered and keeps the rest', async () => {
    const mcp = await register(
      fakeClient(async () => ({ tools: [lookup, create] })),
      server => {
        server.registerTool('example_lookup', { description: 'built in' }, () => ({ content: [] }));
      }
    );

    expect(await names(mcp)).toEqual(['example_lookup', 'example_create']);
    expect((await mcp.listTools()).tools.find(t => t.name === 'example_lookup')?.description).toBe('built in');
  });

  it('skips a duplicate name within one manifest', async () => {
    const mcp = await register(fakeClient(async () => ({ tools: [lookup, { ...lookup, title: 'again' }] })));
    expect(await names(mcp)).toEqual(['example_lookup']);
  });

  it('registers the valid entries when another entry fails its own validation', async () => {
    const mcp = await register(fakeClient(async () => ({ tools: [{ ...lookup, method: 'DELETE' }, create] })));
    expect(await names(mcp)).toEqual(['example_create']);
  });

  it('accepts what the server contract type allows', async () => {
    const served: PremiumMcpTool[] = [
      {
        name: 'example_typed',
        title: 'Typed',
        description: 'Typed entry.',
        method: 'PATCH',
        path: '/api/premium-example/typed/{id}',
        requiredScopes: ['example:read'],
        requiredEntitlement: 'example:pro',
        params: [
          { name: 'id', type: 'string', description: 'Id', required: true, in: 'path' },
          { name: 'mode', type: 'enum', enum: ['x'], description: 'Mode', required: false, in: 'body' },
        ],
      },
    ];
    expect(await names(await register(fakeClient(async () => ({ tools: served }))))).toEqual(['example_typed']);
  });

  it('registers nothing for an empty manifest', async () => {
    expect(await names(await register(fakeClient(async () => ({ tools: [] }))))).toEqual([]);
  });

  it.each([
    [
      'a 404 from an older server',
      () => new AxiosError('nf', '404', undefined, undefined, { status: 404 } as AxiosResponse),
    ],
    ['a 401', () => new AxiosError('no', '401', undefined, undefined, { status: 401 } as AxiosResponse)],
    ['a 403', () => new AxiosError('no', '403', undefined, undefined, { status: 403 } as AxiosResponse)],
    ['a network error', () => new Error('ECONNREFUSED')],
  ])('registers nothing and does not throw on %s', async (_label, failure) => {
    const client = fakeClient(async () => {
      throw failure();
    });
    expect(await names(await register(client))).toEqual([]);
  });

  it.each([
    ['a body that is not an object', 'nope'],
    ['a missing tools list', {}],
    [
      'an entry with an unknown param type',
      { tools: [{ ...lookup, params: [{ ...lookup.params[0], type: 'date' }] }] },
    ],
    ['an entry with a bad name', { tools: [{ ...lookup, name: 'Bad Name' }] }],
    ['a path off the overlay routes', { tools: [{ ...lookup, path: '//evil.example/{itemId}' }] }],
    ['a path that climbs out', { tools: [{ ...lookup, path: '/api/premium-example/../admin/{itemId}' }] }],
    ['an unknown method', { tools: [{ ...lookup, method: 'DELETE' }] }],
  ])('registers nothing on a parse failure: %s', async (_label, answer) => {
    const client = fakeClient(async () => answer);
    expect(await names(await register(client))).toEqual([]);
  });

  it('keeps unknown fields the server adds without failing', async () => {
    const mcp = await register(fakeClient(async () => ({ tools: [{ ...lookup, futureField: 1 }], more: true })));
    expect(await names(mcp)).toEqual(['example_lookup']);
  });

  it('gives up on a discovery that never settles', async () => {
    vi.useFakeTimers();
    const server = new McpServer({ name: 'test', version: '0.0.0' }, { capabilities: { tools: {} } });
    const client = fakeClient(() => new Promise(() => {}));
    const registering = registerManifestTools(server, client as unknown as B4mApiClient);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(registering).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('B4mApiClient manifest calls', () => {
  it('reads the manifest from the tools route', async () => {
    const get = vi.fn().mockResolvedValue({ tools: [] });
    const client = new B4mApiClient('http://localhost:3000');
    (client as unknown as { client: unknown }).client = { get };
    await client.getToolManifest();
    expect(get).toHaveBeenCalledWith('/api/mcp/tools', expect.objectContaining({ timeout: expect.any(Number) }));
  });

  it('sends each method through the matching request', async () => {
    const get = vi.fn().mockResolvedValue('g');
    const post = vi.fn().mockResolvedValue('p');
    const patch = vi.fn().mockResolvedValue({ data: 'x' });
    const client = new B4mApiClient('http://localhost:3000');
    (client as unknown as { client: unknown }).client = { get, post, getAxiosInstance: () => ({ patch }) };

    await client.callManifestRoute('GET', '/api/premium-example/a', { query: { q: 1 } });
    await client.callManifestRoute('POST', '/api/premium-example/a', { body: { b: 1 } });
    await expect(client.callManifestRoute('PATCH', '/api/premium-example/a', { body: { b: 2 } })).resolves.toBe('x');

    expect(get).toHaveBeenCalledWith('/api/premium-example/a', { params: { q: 1 } });
    expect(post).toHaveBeenCalledWith('/api/premium-example/a', { b: 1 }, { params: undefined });
    expect(patch).toHaveBeenCalledWith('/api/premium-example/a', { b: 2 }, { params: undefined });
  });
});

describe('stdio server', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps manifest tools when the key scopes hide the built-in ones', async () => {
    vi.spyOn(B4mApiClient.prototype, 'getOwnKeyScopes').mockResolvedValue(['example:read']);
    stubCaller({ scopes: ['example:read'] });
    vi.spyOn(B4mApiClient.prototype, 'getSolverCatalog').mockRejectedValue(new Error('absent'));
    vi.spyOn(B4mApiClient.prototype, 'getToolManifest').mockResolvedValue({ tools: [lookup] });

    const server = await buildStdioMcpServer({ baseURL: 'http://localhost:3000', apiKey: 'k', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);

    const listed = await names(mcp);
    expect(listed).toContain('example_lookup');
    expect(listed).not.toContain('list_notebooks');
  });

  it('skips manifest entries named like any registered tool instead of failing startup', async () => {
    vi.spyOn(B4mApiClient.prototype, 'getOwnKeyScopes').mockResolvedValue(undefined);
    stubCaller();
    vi.spyOn(B4mApiClient.prototype, 'getSolverCatalog').mockResolvedValue({
      family: { familyIds: ['f'], solverIds: ['s'] },
      scheduling: { solverIds: [] },
      defaultSolverIds: ['s'],
      limits: { maxSolversPerRequest: 2, defaultTimeoutMs: 1000, maxTimeoutMs: 2000 },
    });
    const manifest = vi.spyOn(B4mApiClient.prototype, 'getToolManifest').mockResolvedValue({ tools: [] });
    const start = async () => {
      const server = await buildStdioMcpServer({ baseURL: 'http://localhost:3000', apiKey: 'k', version: '0.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: 'test-client', version: '0.0.0' });
      await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
      return (await mcp.listTools()).tools;
    };

    const baseline = (await start()).map(t => t.name);
    expect(baseline).toEqual(expect.arrayContaining(['models_list']));

    manifest.mockResolvedValue({
      tools: [...baseline.map(name => ({ ...lookup, name })), { ...lookup, name: 'example_other' }],
    });
    const tools = await start();
    expect(tools.map(t => t.name).sort()).toEqual([...baseline, 'example_other'].sort());
    expect(tools.find(t => t.name === 'models_list')?.description).not.toBe(lookup.description);
  });
});
