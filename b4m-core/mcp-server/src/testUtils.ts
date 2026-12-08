import { vi } from 'vitest';
import type { ToolContext } from './context';
import { parseToolsets } from './toolsets';
import type { ApiTransport, TransportResponse } from './transport/types';

export const mockTransport = (impl?: ApiTransport['call']) => {
  const call = vi.fn<ApiTransport['call']>(impl ?? (async () => ({ status: 200, headers: {} })));
  return { call } satisfies ApiTransport & { call: typeof call };
};

export const json = (status: number, body: unknown): TransportResponse => ({ status, headers: {}, json: body });

export const makeCtx = (over: Partial<ToolContext> = {}): ToolContext => ({
  transport: mockTransport(),
  kind: 'stdio',
  scopes: 'all',
  exposureCeiling: 'private',
  toolsets: parseToolsets('all'),
  waitBudgetSeconds: 900,
  baseUrl: 'https://app.example.com',
  ...over,
});

/** An in-memory client connected to a server carrying every tool, resource and prompt `ctx` allows. */
export async function connectClient(ctx: ToolContext) {
  const [{ Client }, { InMemoryTransport }, { McpServer }, register] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/inMemory.js'),
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('./register'),
  ]);
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  register.registerBike4MindTools(server, ctx);
  register.registerBike4MindResources(server, ctx);
  register.registerBike4MindPrompts(server, ctx);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

export const resultText = (r: { content: unknown }) => (r.content as { type: string; text: string }[])[0].text;
