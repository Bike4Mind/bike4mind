import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registerBike4MindTools } from '../../register';
import { makeCtx } from '../../testUtils';
import { parseToolsets } from '../../toolsets';
import { whoami } from './whoami';

// No shipped tool is scoped yet, so scoped fixtures are appended to the real catalog to exercise hidden_tools end to end.
const fixture = vi.hoisted(() => async (name: string, toolset: string, scope: string) => {
  const { z } = await import('zod');
  const { envelope, ok } = await import('../../results');
  return {
    name,
    title: name,
    description: name,
    toolset,
    scope,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {},
    outputSchema: envelope(z.object({})),
    handler: async () => ok({}),
  };
});

vi.mock('../../jobs/tools', async importOriginal => {
  const actual = await importOriginal<typeof import('../../jobs/tools')>();
  return {
    ...actual,
    jobTools: [
      ...actual.jobTools,
      await fixture('lacks_scope', 'jobs', 'files:read'),
      await fixture('holds_scope', 'jobs', 'me:read'),
    ],
  };
});

vi.mock('../about', async importOriginal => {
  const actual = await importOriginal<typeof import('../about')>();
  return { ...actual, aboutTools: [...actual.aboutTools, await fixture('disabled_toolset', 'about', 'files:read')] };
});

describe('whoami hidden_tools over an in-memory MCP client', () => {
  it('lists only the scoped tools in enabled toolsets the key cannot see, with the scope each needs', async () => {
    const ctx = makeCtx({ kind: 'http', scopes: ['me:read'], toolsets: parseToolsets('account') });
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const registered = registerBike4MindTools(server, ctx);
    expect(registered).toContain('holds_scope');
    expect(registered).not.toContain('lacks_scope');
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);

    const res = await client.callTool({ name: 'whoami', arguments: {} });
    const result = z.object(whoami.outputSchema).parse(res.structuredContent).result!;
    expect(result.credential.hidden_tools).toEqual([{ name: 'lacks_scope', toolset: 'jobs', scope: 'files:read' }]);
  });
});
