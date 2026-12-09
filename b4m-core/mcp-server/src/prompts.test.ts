import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { registerBike4MindPrompts, type UpstreamPrompts } from './prompts';
import { registerBike4MindResources, PUBLISH_RULES_URI } from './resources';
import { DEFAULT_TOOLSETS } from './toolsets';
import type { ToolContext } from './context';
import { makeCtx } from './testUtils';

// Publishing only: the notebook prompt and resource have their own tests.
const ALL = makeCtx({ toolsets: new Set(['jobs', 'live_artifacts']), scopes: 'all' });

async function connect(ctx: ToolContext = ALL, upstream?: UpstreamPrompts) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerBike4MindPrompts(server, ctx, { upstream });
  registerBike4MindResources(server, ctx);
  const client = new Client({ name: 'c', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const fakeUpstream = (): UpstreamPrompts => ({
  list: vi.fn(async () => [{ name: 'weekly-review' }, { name: 'publish-live-artifact', description: 'theirs' }]),
  get: vi.fn(async name => ({ messages: [{ role: 'user', content: { type: 'text', text: `upstream ${name}` } }] })),
});

describe('registerBike4MindPrompts', () => {
  it('(AC) lists upstream prompts first, then publish-live-artifact, deduped by name', async () => {
    const own = await connect();
    expect((await own.listPrompts()).prompts.map(p => p.name)).toEqual(['publish-live-artifact']);
    const withUpstream = await connect(ALL, {
      ...fakeUpstream(),
      list: async () => [{ name: 'weekly-review' }],
    });
    expect((await withUpstream.listPrompts()).prompts.map(p => p.name)).toEqual([
      'weekly-review',
      'publish-live-artifact',
    ]);
    const clash = await connect(ALL, fakeUpstream());
    const prompts = (await clash.listPrompts()).prompts;
    expect(prompts.map(p => p.name)).toEqual(['weekly-review', 'publish-live-artifact']);
    expect(prompts[1].description).toBe('theirs');
  });

  it('gets the static prompt locally and the rest upstream', async () => {
    const upstream = { ...fakeUpstream(), list: async () => [{ name: 'weekly-review' }] };
    const client = await connect(ALL, upstream);
    const mine = await client.getPrompt({ name: 'publish-live-artifact', arguments: { page: 'abc123' } });
    const text = (mine.messages[0].content as { text: string }).text;
    expect(text).toContain('abc123');
    expect(text).toContain(PUBLISH_RULES_URI);
    expect(upstream.get).not.toHaveBeenCalled();
    const theirs = await client.getPrompt({ name: 'weekly-review' });
    expect((theirs.messages[0].content as { text: string }).text).toBe('upstream weekly-review');
    await expect(client.getPrompt({ name: 'nope' })).rejects.toThrow(/Unknown prompt/);
  });

  it('hides the publish prompt and rules without the live_artifacts toolset or the publish scope', async () => {
    for (const ctx of [
      makeCtx({ toolsets: new Set(['about', 'jobs']), scopes: 'all' }),
      makeCtx({ toolsets: new Set(DEFAULT_TOOLSETS), scopes: ['me:read'] }),
    ]) {
      const client = await connect(ctx);
      expect((await client.listPrompts()).prompts).toEqual([]);
      expect(client.getServerCapabilities()?.resources).toBeUndefined();
    }
  });
});

describe('registerBike4MindResources', () => {
  it('(AC) lists and serves b4m://docs/publish-rules as ASCII markdown', async () => {
    const client = await connect();
    expect((await client.listResources()).resources).toEqual([
      expect.objectContaining({ uri: PUBLISH_RULES_URI, mimeType: 'text/markdown' }),
    ]);
    const [doc] = (await client.readResource({ uri: PUBLISH_RULES_URI })).contents as { text: string }[];
    expect(doc.text).toMatch(/^# Publishing Live Artifacts/);
    expect(doc.text).toMatch(/At most 50 files, 10 MB per file and 50 MB per page/);
    expect(/^[\x20-\x7e\n]*$/.test(doc.text)).toBe(true);
  });
});
