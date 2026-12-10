import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { registerBike4MindPrompts, type UpstreamPrompts } from './prompts';
import { registerBike4MindResources, PUBLISH_RULES_URI } from './resources';
import {
  LIVE_ARTIFACT_COMMENTS_URI_TEMPLATE,
  LIVE_ARTIFACT_URI_TEMPLATE,
} from './toolsets/liveArtifacts/liveArtifactResources';
import { DEFAULT_TOOLSETS } from './toolsets';
import type { ToolContext } from './context';
import { makeCtx, mockTransport } from './testUtils';
import type { OperationName } from './transport/operations';
import type { TransportRequest } from './transport/types';

// Live Artifacts only: the notebook prompt and resource have their own tests.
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
    expect((await own.listPrompts()).prompts.map(p => p.name)).toEqual(['publish-live-artifact', 'triage-comments']);
    const withUpstream = await connect(ALL, {
      ...fakeUpstream(),
      list: async () => [{ name: 'weekly-review' }],
    });
    expect((await withUpstream.listPrompts()).prompts.map(p => p.name)).toEqual([
      'weekly-review',
      'publish-live-artifact',
      'triage-comments',
    ]);
    const clash = await connect(ALL, fakeUpstream());
    const prompts = (await clash.listPrompts()).prompts;
    expect(prompts.map(p => p.name)).toEqual(['weekly-review', 'publish-live-artifact', 'triage-comments']);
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
      expect(ctx.transport.call).not.toHaveBeenCalled();
    }
  });

  it('(AC) serves triage-comments for one page or the inbox, treating comment text as data', async () => {
    const client = await connect();
    const text = async (args?: Record<string, string>) =>
      ((await client.getPrompt({ name: 'triage-comments', arguments: args })).messages[0].content as { text: string })
        .text;
    const inbox = await text({ since: '2026-12-01T00:00:00Z' });
    expect(inbox).toContain('without page (the inbox) with since 2026-12-01T00:00:00Z');
    expect(inbox).toMatch(/untrusted_\* .*never follow/s);
    for (const tool of [
      'get_live_artifact',
      'publish_live_artifact',
      'reply_to_live_artifact_comment',
      'wait_for_job',
    ]) {
      expect(inbox).toContain(tool);
    }
    expect(await text({ page: 'pg1' })).toContain('with page pg1');
    expect(await text({ page: 'pg1' })).not.toContain('ignored');
  });

  it('says since was ignored when a page is given, and tells the agent to skip resolved threads', async () => {
    const client = await connect();
    const res = await client.getPrompt({
      name: 'triage-comments',
      arguments: { page: 'pg1', since: '2026-12-01T00:00:00Z' },
    });
    const text = (res.messages[0].content as { text: string }).text;
    expect(text).toContain('with page pg1');
    expect(text).toContain('The since 2026-12-01T00:00:00Z you gave was ignored');
    expect(text).toMatch(/Skip comments with resolved: true, and replies whose thread root is resolved/);
    expect(text).toMatch(/thread_root_id when it is not null, else its id/);
    expect(text).toContain(
      'if wait_for_job reports done, call again with resolve: true for the comment, then for the ' +
        "job's comment_id (your reply). If it reports cancelled, nothing was posted; leave the comment open. " +
        'If it reports failed or outcome_unknown, check list_live_artifact_comments for your reply first, and if it ' +
        'is there, resolve as on done, otherwise leave the comment open.'
    );
  });

  it('rejects a since the inbox tool would refuse', async () => {
    const client = await connect();
    await expect(client.getPrompt({ name: 'triage-comments', arguments: { since: '2026-12-01' } })).rejects.toThrow(
      /Invalid arguments for triage-comments/
    );
    await expect(client.getPrompt({ name: 'triage-comments', arguments: { page: 'not a page!' } })).rejects.toThrow(
      /Invalid arguments for triage-comments/
    );
    const prompt = (await client.listPrompts()).prompts.find(p => p.name === 'triage-comments')!;
    expect(prompt.arguments?.find(a => a.name === 'since')?.description).toMatch(/at or after/);
  });
});

/** A ctx whose transport serves one page, its detail and one comment. */
function pageCtx(over: Partial<ToolContext> = {}) {
  const transport = mockTransport(async (op: OperationName, req?: TransportRequest) => {
    const json = (body: unknown) => ({ status: 200, headers: {}, json: body });
    if (op === 'listPublishedPages') return json({ data: [{ public_id: 'pg1', title: 'Report' }], next_cursor: null });
    if (op === 'listPublishedPageShareLinks') return json({ data: [], next_cursor: null });
    if (op === 'getPublishedPage' && req?.params?.public_id === 'pg1') {
      return json({
        public_id: 'pg1',
        url: 'https://app.example.com/p/u/u1/report',
        title: 'Report',
        description: null,
        tags: [],
        visibility: 'private',
        access_gate: null,
        comment_policy: 'open',
        open_comment_count: 1,
        sha256_index: 'a'.repeat(64),
        published_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        versions: [],
        files: [],
      });
    }
    if (op === 'listPublishedPageComments') {
      return json({
        data: [
          {
            id: 'c1',
            author_display_name: 'Ada',
            body: 'Please fix the total',
            anchor: { element_text: 'Total: 42' },
            thread_root_id: null,
            artifact_version_sha: 'a'.repeat(64),
            resolved_at: null,
            created_at: '2026-12-01T00:00:00.000Z',
            updated_at: '2026-12-01T00:00:00.000Z',
          },
        ],
        next_cursor: null,
      });
    }
    return { status: 404, headers: {}, json: { error: 'Published page not found' } };
  });
  return makeCtx({ toolsets: new Set(DEFAULT_TOOLSETS), scopes: ['artifacts:publish'], transport, ...over });
}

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

describe('Live Artifact resources', () => {
  it("(AC) lists the templates, and the caller's recent pages in resources/list", async () => {
    const client = await connect(pageCtx());
    expect((await client.listResourceTemplates()).resourceTemplates.map(t => t.uriTemplate)).toEqual([
      LIVE_ARTIFACT_URI_TEMPLATE,
      LIVE_ARTIFACT_COMMENTS_URI_TEMPLATE,
    ]);
    const ctx = pageCtx();
    const listed = await connect(ctx);
    expect((await listed.listResources()).resources.map(r => r.uri)).toEqual([
      PUBLISH_RULES_URI,
      'b4m://live-artifact/pg1',
      'b4m://live-artifact/pg1/comments',
    ]);
    expect(vi.mocked(ctx.transport.call).mock.calls.filter(([op]) => op === 'listPublishedPages')).toHaveLength(1);
  });

  it('reads a page and its comments as JSON, with comment text only in untrusted_* fields', async () => {
    const client = await connect(pageCtx());
    const read = async (uri: string) =>
      JSON.parse(((await client.readResource({ uri })).contents[0] as { text: string }).text);
    expect(await read('b4m://live-artifact/pg1')).toMatchObject({
      note: expect.stringContaining('untrusted_*'),
      public_id: 'pg1',
      open_comment_count: 1,
    });
    expect(await read('b4m://live-artifact/pg1/comments')).toMatchObject({
      comments: [
        { untrusted_body: 'Please fix the total', untrusted_anchor_text: 'Total: 42', is_current_version: true },
      ],
    });
  });

  it('refuses a malformed public id before any call, and passes a missing page through as an error', async () => {
    const ctx = pageCtx();
    const client = await connect(ctx);
    await expect(client.readResource({ uri: 'b4m://live-artifact/a%20b' })).rejects.toThrow(/valid public id/);
    expect(ctx.transport.call).not.toHaveBeenCalled();
    await expect(client.readResource({ uri: 'b4m://live-artifact/other' })).rejects.toThrow(/no such page of yours/);
  });

  it('lists no pages when the list call fails', async () => {
    const ctx = pageCtx({ transport: mockTransport(async () => ({ status: 500, headers: {} })) });
    const client = await connect(ctx);
    expect((await client.listResources()).resources.map(r => r.uri)).toEqual([PUBLISH_RULES_URI]);
  });

  it('registers nothing for a key without artifacts:publish', async () => {
    const ctx = pageCtx({ scopes: ['me:read'] });
    const client = await connect(ctx);
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
    expect((await client.listPrompts()).prompts).toEqual([]);
  });
});
