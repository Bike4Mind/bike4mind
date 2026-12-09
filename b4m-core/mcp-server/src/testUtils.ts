import { vi } from 'vitest';
import type { ToolContext } from './context';
import { parseToolsets } from './toolsets';
import { BlobHostError, type BlobClient } from './transport/blobs';
import type { ApiTransport, TransportResponse } from './transport/types';

export const mockTransport = (impl?: ApiTransport['call']) => {
  const call = vi.fn<ApiTransport['call']>(impl ?? (async () => ({ status: 200, headers: {} })));
  return { call } satisfies ApiTransport & { call: typeof call };
};

export const json = (status: number, body: unknown): TransportResponse => ({ status, headers: {}, json: body });

/** An in-memory BlobClient: `files` maps a URL to the bytes GET returns; every PUT is recorded. */
export const mockBlobs = (files: Record<string, Uint8Array | string> = {}) => {
  const puts: { url: string; headers: Record<string, string>; body: Uint8Array }[] = [];
  const get = vi.fn<BlobClient['get']>(async url => {
    const hit = files[url];
    if (hit === undefined) return { status: 404, headers: {}, bytes: new Uint8Array() };
    return { status: 200, headers: {}, bytes: typeof hit === 'string' ? new TextEncoder().encode(hit) : hit };
  });
  const put = vi.fn<BlobClient['put']>(async (url, init) => {
    puts.push({ url, headers: init.headers ?? {}, body: init.body });
    return { status: 200 };
  });
  // Mirrors assertBlobHost for the makeCtx base origin and one storage origin.
  const resolve = vi.fn<BlobClient['resolve']>(async url => {
    const abs = new URL(url, 'https://app.example.com');
    if (!['https://app.example.com', 'https://storage.example.com'].includes(abs.origin)) {
      throw new BlobHostError(`Refused a transfer to ${abs.host}: not this deployment or its storage.`);
    }
    return abs.toString();
  });
  return { get, put, resolve, puts, files };
};

export const makeCtx = (over: Partial<ToolContext> = {}): ToolContext => ({
  transport: mockTransport(),
  blobs: mockBlobs(),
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
  const [{ Client }, { InMemoryTransport }, { McpServer }, register, resources, prompts] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/inMemory.js'),
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('./register'),
    import('./resources'),
    import('./prompts'),
  ]);
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  register.registerBike4MindTools(server, ctx);
  resources.registerBike4MindResources(server, ctx);
  prompts.registerBike4MindPrompts(server, ctx);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

export const resultText = (r: { content: unknown }) => (r.content as { type: string; text: string }[])[0].text;
