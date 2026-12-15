import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from './context';
import { hiddenTools, readOnlyToolsets, registerBike4MindTools, selectTools } from './register';
import { envelope, ok } from './results';
import { defineTool } from './tool';
import { makeCtx, resultText } from './testUtils';
import { parseToolsets } from './toolsets';

const handler = vi.fn(async (args: Record<string, unknown>) => ok({ args }));

const renamed = defineTool({
  name: 'read_thing',
  title: 'Read a thing',
  description: 'Reads a thing.',
  toolset: 'about',
  scope: null,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { thing_id: z.string().min(1), depth: z.number().int().default(3) },
  outputSchema: envelope(z.object({ args: z.record(z.string(), z.unknown()) })),
  stdioAliases: [
    'get_thing',
    {
      name: 'fetch_thing',
      inputSchema: { thingId: z.string() },
      mapArgs: ({ thingId }) => ({ thing_id: thingId }),
    },
  ],
  handler: async args => handler(args),
});

const stdioOnly = defineTool({
  name: 'local_thing',
  title: 'Local thing',
  description: 'Stdio only.',
  toolset: 'about',
  scope: 'files:read',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {},
  outputSchema: envelope(z.object({})),
  hosted: false,
  handler: async () => ok({}),
});

async function connect(ctx: ToolContext) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  const names = registerBike4MindTools(server, ctx, [renamed, stdioOnly]);
  const client = new Client({ name: 'c', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, names };
}

describe('registerBike4MindTools', () => {
  it('passes a string alias through and maps an object alias onto the canonical arguments, defaults applied', async () => {
    const { client } = await connect(makeCtx({ kind: 'stdio' }));
    await client.callTool({ name: 'get_thing', arguments: { thing_id: 'a' } });
    expect(handler).toHaveBeenLastCalledWith({ thing_id: 'a', depth: 3 });
    const res = await client.callTool({ name: 'fetch_thing', arguments: { thingId: 'b' } });
    expect(res.isError).toBeFalsy();
    expect(handler).toHaveBeenLastCalledWith({ thing_id: 'b', depth: 3 });
  });

  it('lists an object alias with its own input schema and a deprecation note', async () => {
    const { client } = await connect(makeCtx({ kind: 'stdio' }));
    const alias = (await client.listTools()).tools.find(t => t.name === 'fetch_thing');
    expect(Object.keys(alias?.inputSchema.properties ?? {})).toEqual(['thingId']);
    expect(alias?.description).toMatch(/^Deprecated: use read_thing\./);
  });

  it('answers mapped arguments the canonical schema rejects with a tool error, not a call', async () => {
    handler.mockClear();
    const { client } = await connect(makeCtx({ kind: 'stdio' }));
    const res = await client.callTool({ name: 'fetch_thing', arguments: { thingId: '' } });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/^fetch_thing failed: use read_thing:/);
    expect(handler).not.toHaveBeenCalled();
  });

  it('registers no alias and no stdio-only tool on hosted', async () => {
    const { names } = await connect(makeCtx({ kind: 'http' }));
    expect(names).toEqual(['read_thing']);
  });

  it('registers a stdio-only tool on stdio', async () => {
    const { names } = await connect(makeCtx({ kind: 'stdio' }));
    expect(names).toEqual(['local_thing', 'read_thing', 'get_thing', 'fetch_thing']);
  });
});

describe('hosted: false', () => {
  const tools = [renamed, stdioOnly];

  it('is dropped by selectTools when kind is http or absent', () => {
    expect(selectTools(makeCtx({ kind: 'http' }), tools).map(t => t.name)).toEqual(['read_thing']);
    expect(selectTools({ toolsets: makeCtx().toolsets, scopes: 'all' }, tools).map(t => t.name)).toEqual([
      'read_thing',
    ]);
  });

  it('is never reported as hidden on hosted, even when its scope is missing', () => {
    expect(hiddenTools(makeCtx({ kind: 'http', scopes: [] }), tools)).toEqual([]);
    expect(hiddenTools(makeCtx({ kind: 'stdio', scopes: [] }), tools).map(t => t.name)).toEqual(['local_thing']);
  });
});

describe('readOnlyToolsets', () => {
  it('keeps a toolset only when every tool in it is read-only', () => {
    expect(readOnlyToolsets([renamed, stdioOnly])).toEqual(['about']);
    const writer = { ...stdioOnly, annotations: { ...stdioOnly.annotations, readOnlyHint: false } };
    expect(readOnlyToolsets([renamed, writer])).toEqual([]);
  });

  it('derives the shipped read-only toolsets from the annotations', () => {
    expect(readOnlyToolsets()).toEqual(['about', 'account', 'lakes', 'notebooks', 'search_fetch']);
  });
});

describe('stdio alternate scopes', () => {
  /** Scoped tools a key holding only `scope` sees; the scope-free tools are listed for every key. */
  const scoped = (scope: string, kind: 'stdio' | 'http') =>
    selectTools({ kind, scopes: [scope], toolsets: parseToolsets('chat,generate,lakes,notebooks') })
      .filter(t => t.scope !== null)
      .map(t => t.name);

  it.each([
    ['ai:generate', ['generate_image', 'send_message']],
    ['notebooks:write', ['search_notebooks']],
    ['datalake:query', ['list_lakes', 'search_lakes']],
  ])('lists the tools whose routes accept %s on stdio', (scope, names) => {
    expect(scoped(scope, 'stdio')).toEqual(names);
  });

  it.each([
    ['ai:generate', ['generate_image']],
    ['notebooks:write', []],
    ['datalake:query', ['search_lakes']],
  ])('does not include stdio-only scope matches on hosted for %s', (scope, names) => {
    expect(scoped(scope, 'http')).toEqual(names);
  });
});

describe('registration with shared and stdio-only alternate scopes', () => {
  const sharedTool = {
    ...renamed,
    scope: 'files:read',
    alsoScopes: ['files:write'],
    stdioAlternateScopes: ['notebooks:write'],
  };
  const localTool = {
    ...stdioOnly,
    alsoScopes: sharedTool.alsoScopes,
    stdioAlternateScopes: sharedTool.stdioAlternateScopes,
  };
  const tools = [sharedTool, localTool];

  it.each([
    ['http', 'files:write', ['read_thing']],
    ['http', 'notebooks:write', []],
    ['stdio', 'files:write', ['local_thing', 'read_thing']],
    ['stdio', 'notebooks:write', ['local_thing', 'read_thing']],
  ] as const)('lists the allowed tools on %s for %s', (kind, scope, names) => {
    const ctx = makeCtx({ kind, scopes: [scope] });
    expect(selectTools(ctx, tools).map(t => t.name)).toEqual(names);
  });

  it('treats an unspecified transport as hosted when checking alternate scopes', () => {
    const { toolsets } = makeCtx();
    expect(selectTools({ toolsets, scopes: ['files:write'] }, tools)).toEqual([sharedTool]);
    expect(selectTools({ toolsets, scopes: ['notebooks:write'] }, tools)).toEqual([]);
  });
});
