import { describe, expect, it } from 'vitest';
import { runMcpReleaseSmoke, STEPS, type SmokeConfig, type StepName } from './runMcpReleaseSmoke';

const MCP_KEY = 'b4m_live_mcpkeysecret';
const COMMENTER_KEY = 'b4m_live_commentersecret';
const OWNER_TOKEN = 'eyJowner.token.secret';
const NONCE = 'n0nce';

type Fault =
  | 'missing-tool'
  | 'published-public'
  | 'widen-unconfirmed'
  | 'comment-refused'
  | 'inbox-empty'
  | 'republish-unchanged'
  | 'resolve-ignored'
  | 'restore-wrong'
  | 'still-readable'
  | 'unreadable-after-unpublish'
  | 'leaky-error'
  | 'leaky-comment'
  | 'leaky-approve';

// The deployment's clock: comments carry it as createdAt, and the inbox filters by it.
const SERVER_NOW = '2026-12-18T12:00:00.000Z';

/** An in-memory hosted MCP deployment: the live-artifact tools, the confirmation API and the viewer comment route. */
function fakeDeployment({
  faults = [],
  decision = 'approved',
  pendingPolls = 0,
  ignored = [],
}: { faults?: Fault[]; decision?: string; pendingPolls?: number; ignored?: string[] } = {}) {
  const has = (f: Fault) => faults.includes(f);
  const page = { id: 'pg1', visibility: 'private', sha: 'sha-v1', live: true, previous: [] as string[] };
  const comments: {
    id: string;
    thread_root_id: string | null;
    resolved: boolean;
    anchor: string;
    createdAt: string;
  }[] = [];
  const confirmations = new Map<string, { status: string; apply: () => void; polls: number }>();
  const calls: string[] = [];
  let seq = 0;

  const ask = (apply: () => void) => {
    const id = `c${++seq}`;
    confirmations.set(id, { status: 'pending', apply, polls: 0 });
    return { status: 'needs_confirmation', job: `confirmation:${id}`, confirm_url: `https://app.test/confirm/${id}` };
  };
  const done = (result: Record<string, unknown>) => ({ status: 'done', result });
  const toolError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

  const tools: Record<string, (a: Record<string, unknown>) => unknown> = {
    publish_live_artifact: a => {
      if (!a.page) {
        if (a.tier !== 'organization' || a.scope_id !== 'org-1')
          return toolError('first publish must be organization tier');
        return done({
          public_id: page.id,
          sha256_index: page.sha,
          visibility: has('published-public') ? 'public' : 'private',
        });
      }
      return ask(() => {
        page.previous.push(page.sha);
        if (!has('republish-unchanged')) page.sha = 'sha-v2';
      });
    },
    update_live_artifact: a => {
      if (a.restore_version) {
        return ask(() => {
          page.sha = has('restore-wrong') ? 'sha-other' : (page.previous.pop() ?? page.sha);
        });
      }
      if (has('widen-unconfirmed')) return done({ public_id: page.id, visibility: 'private' });
      return ask(() => {
        page.visibility = String(a.visibility);
      });
    },
    get_live_artifact: () => {
      if (page.live || has('still-readable')) {
        return done({ public_id: page.id, visibility: page.visibility, sha256_index: page.sha });
      }
      if (has('unreadable-after-unpublish'))
        return toolError('Reading the page failed with HTTP 500. Try again shortly.');
      return toolError(
        'Reading the page failed: no such page of yours (a page you do not own also reads as not found).'
      );
    },
    list_live_artifact_comments: a => {
      if (has('inbox-empty') && !a.page) return done({ comments: [], next_cursor: null });
      const since = typeof a.since === 'string' ? Date.parse(a.since) : -Infinity;
      return done({
        comments: comments
          .filter(c => Date.parse(c.createdAt) >= since)
          .map(c => ({
            id: c.id,
            thread_root_id: c.thread_root_id,
            resolved: c.resolved,
            untrusted_anchor_text: c.anchor,
            page: { public_id: page.id },
          })),
        next_cursor: null,
      });
    },
    // As the real tool on a page above the ceiling: the reply waits for confirmation and the resolve needs a second call.
    reply_to_live_artifact_comment: a => {
      if (a.reply) {
        return ask(() =>
          comments.push({
            id: `r${++seq}`,
            thread_root_id: String(a.comment_id),
            resolved: false,
            anchor: '',
            createdAt: SERVER_NOW,
          })
        );
      }
      return ask(() => {
        const root = comments.find(c => c.id === a.comment_id);
        if (root && !has('resolve-ignored')) root.resolved = true;
      });
    },
    unpublish_live_artifact: () =>
      ask(() => {
        page.live = false;
      }),
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    const headers = init?.headers as Record<string, string>;
    const auth = headers.authorization;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (pathname === '/mcp') {
      if (auth !== `Bearer ${MCP_KEY}`) return json(401, { error: 'bad key' });
      const reply = (result: unknown) => json(200, { jsonrpc: '2.0', id: body.id, result });
      if (body.method === 'initialize') return reply({ serverInfo: { name: 'bike4mind' } });
      if (body.method === 'tools/list') {
        const names = Object.keys(tools).filter(n => !(has('missing-tool') && n === 'unpublish_live_artifact'));
        return reply({ tools: names.map(name => ({ name })) });
      }
      const { name, arguments: args } = body.params;
      calls.push(name);
      const out = tools[name](args) as Record<string, unknown>;
      if (has('leaky-error') && name === 'get_live_artifact') return reply(toolError(`key ${MCP_KEY} rejected`));
      return reply('isError' in out ? out : { structuredContent: out, content: [{ type: 'text', text: '' }] });
    }
    if (pathname.startsWith('/api/publish/annotations/')) {
      if (auth !== `Bearer ${COMMENTER_KEY}`) return json(401, { error: 'bad key' });
      if (has('comment-refused')) return json(403, { error: 'Comments are closed' });
      if (has('leaky-comment')) return json(403, { error: `key ${COMMENTER_KEY} may not comment` });
      comments.push({
        id: 'cm1',
        thread_root_id: null,
        resolved: false,
        anchor: body.anchor.elementText,
        createdAt: SERVER_NOW,
      });
      return json(201, { id: 'cm1', createdAt: SERVER_NOW });
    }
    const m = /^\/api\/v1\/mcp-confirmations\/([^/]+)(\/approve)?$/.exec(pathname);
    if (m) {
      const row = confirmations.get(m[1]);
      if (!row) return json(404, { error: 'No such action' });
      if (init?.method === 'DELETE') {
        if (auth !== `Bearer ${MCP_KEY}`) return json(401, { error: 'bad key' });
        if (row.status === 'pending') row.status = 'withdrawn';
        calls.push(`withdraw ${m[1]}`);
        return json(200, { id: m[1], status: row.status });
      }
      if (m[2]) {
        if (auth !== `Bearer ${OWNER_TOKEN}`) return json(401, { error: 'jwt only' });
        if (has('leaky-approve')) throw new Error(`fetch failed for token ${OWNER_TOKEN}`);
        row.status = decision;
        if (decision === 'approved') row.apply();
        calls.push('approve');
        return json(200, { id: m[1], status: row.status });
      }
      if (auth !== `Bearer ${MCP_KEY}`) return json(401, { error: 'bad key' });
      // The person on the confirm page answers after `pendingPolls` polls.
      if (row.status === 'pending' && !ignored.includes(m[1]) && row.polls++ >= pendingPolls) {
        row.status = decision;
        if (decision === 'approved') row.apply();
      }
      return json(200, { id: m[1], status: row.status });
    }
    return json(404, { error: 'not found' });
  };

  return { fetch: fetchImpl as typeof fetch, calls, page };
}

type Fetch = typeof fetch;

/** A request that never answers until its signal aborts, as a host that accepts the connection and goes quiet. */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const signal = init?.signal;
    signal?.addEventListener('abort', () => reject(signal.reason));
  });

function run(
  deployment: ReturnType<typeof fakeDeployment>,
  overrides: Partial<SmokeConfig> = {},
  localClockStart = Date.parse(SERVER_NOW),
  wrapFetch: (inner: Fetch, now: () => number) => Fetch = inner => inner
) {
  const lines: string[] = [];
  let clock = localClockStart;
  const config: SmokeConfig = {
    baseUrl: 'https://app.test',
    mcpKey: MCP_KEY,
    commenterKey: COMMENTER_KEY,
    orgId: 'org-1',
    ownerToken: OWNER_TOKEN,
    confirmTimeoutMs: 10_000,
    pollIntervalMs: 1_000,
    nonce: NONCE,
    ...overrides,
  };
  const result = runMcpReleaseSmoke(config, {
    fetch: wrapFetch(deployment.fetch, () => clock),
    sleep: async ms => {
      clock += ms;
    },
    now: () => clock,
    log: line => lines.push(line),
  });
  return result.then(r => ({ result: r, lines }));
}

describe('runMcpReleaseSmoke', () => {
  it('passes all nine steps in token mode, approving each held action through the API', async () => {
    const deployment = fakeDeployment();
    const { result, lines } = await run(deployment);
    expect(result).toEqual({ ok: true });
    expect(lines.filter(l => l.startsWith('PASS ')).map(l => l.slice(5))).toEqual([...STEPS]);
    // widen, republish, reply, resolve, restore, unpublish
    expect(deployment.calls.filter(c => c === 'approve')).toHaveLength(6);
    expect(deployment.page.live).toBe(false);
  });

  it('in interactive mode prints each confirm URL and waits for the answer', async () => {
    const deployment = fakeDeployment({ pendingPolls: 2 });
    const { result, lines } = await run(deployment, { ownerToken: undefined });
    expect(result).toEqual({ ok: true });
    expect(lines.filter(l => l.startsWith('ACTION approve '))).toHaveLength(6);
    expect(lines).toContain('ACTION approve update_live_artifact at https://app.test/confirm/c1');
    expect(deployment.calls).not.toContain('approve');
  });

  it.each<[Fault, StepName]>([
    ['missing-tool', 'connect'],
    ['published-public', 'publish-private'],
    ['widen-unconfirmed', 'widen-org'],
    ['comment-refused', 'second-account-comment'],
    ['inbox-empty', 'inbox-shows-comment'],
    ['republish-unchanged', 'republish-edits'],
    ['resolve-ignored', 'reply-and-resolve'],
    ['restore-wrong', 'restore'],
    ['still-readable', 'unpublish'],
    ['unreadable-after-unpublish', 'unpublish'],
  ])('a %s deployment fails at %s and names it', async (fault, step) => {
    const { result, lines } = await run(fakeDeployment({ faults: [fault] }));
    expect(result).toMatchObject({ ok: false, step });
    expect(lines.some(l => l.startsWith(`FAIL ${step}: `))).toBe(true);
  });

  it('fails the step whose confirmation is declined', async () => {
    const { result } = await run(fakeDeployment({ decision: 'declined' }));
    expect(result).toEqual({
      ok: false,
      step: 'widen-org',
      reason: 'update_live_artifact confirmation ended declined',
    });
  });

  it('fails the step when nobody approves before the timeout, and withdraws what it left waiting', async () => {
    const deployment = fakeDeployment({ pendingPolls: 100_000 });
    const { result, lines } = await run(deployment, { ownerToken: undefined, confirmTimeoutMs: 600_000 });
    expect(result).toMatchObject({
      ok: false,
      step: 'widen-org',
      reason: 'update_live_artifact was not approved within 600s',
    });
    // The widen is withdrawn; the cleanup unpublish waits two minutes, not ten, then is withdrawn too.
    expect(lines).toContain('CLEANUP unpublishing pg1 (needs the owner to approve it)');
    expect(lines.some(l => l.startsWith('CLEANUP failed') && l.includes('120s cleanup budget is spent'))).toBe(true);
    expect(deployment.calls.filter(c => c.startsWith('withdraw '))).toEqual(['withdraw c1', 'withdraw c2']);
  });

  it("finds the comment in the inbox by the server's timestamp when the local clock runs ahead", async () => {
    const { result } = await run(fakeDeployment(), {}, Date.parse(SERVER_NOW) + 10 * 60_000);
    expect(result).toEqual({ ok: true });
  });

  it('unpublishes the page after a failure midway, withdrawing no confirmation that already settled', async () => {
    const deployment = fakeDeployment({ faults: ['comment-refused'] });
    const { lines } = await run(deployment);
    expect(lines).toContain('CLEANUP unpublishing pg1');
    expect(deployment.page.live).toBe(false);
    // The widen (c1) was approved before the failure, and the cleanup unpublish (c2) was approved too.
    expect(deployment.calls.filter(c => c.startsWith('withdraw '))).toEqual([]);
  });

  it('withdraws the widen it gave up on, but not the cleanup unpublish the owner then approved', async () => {
    const deployment = fakeDeployment({ ignored: ['c1'] });
    const { result } = await run(deployment, { ownerToken: undefined, confirmTimeoutMs: 600_000 });
    expect(result).toMatchObject({ ok: false, step: 'widen-org' });
    expect(deployment.page.live).toBe(false);
    expect(deployment.calls.filter(c => c.startsWith('withdraw '))).toEqual(['withdraw c1']);
  });

  it('fails the step whose request never answers, and still cleans up', async () => {
    const deployment = fakeDeployment();
    const { result } = await run(
      deployment,
      { requestTimeoutMs: 50 },
      undefined,
      inner => (url, init) => (String(url).includes('/api/publish/annotations/') ? hang(init) : inner(url, init))
    );
    expect(result).toEqual({
      ok: false,
      step: 'second-account-comment',
      reason: 'POST /api/publish/annotations/pg1 got no answer within 1s',
    });
    expect(deployment.page.live).toBe(false);
  });

  it("bounds a cleanup request that never answers by what is left of the cleanup's two minutes", async () => {
    const deployment = fakeDeployment({ ignored: ['c1', 'c2'] });
    let cleanupStart: number | undefined;
    // pollIntervalMs 970 puts a poll of c2 at 119.31 s into cleanup, about 0.7 s before its budget runs out.
    const { result, lines } = await run(
      deployment,
      { ownerToken: undefined, confirmTimeoutMs: 600_000, pollIntervalMs: 970, requestTimeoutMs: 600_000 },
      undefined,
      (inner, now) => (url, init) => {
        if (!String(url).endsWith('/mcp-confirmations/c2') || init?.method !== 'GET') return inner(url, init);
        cleanupStart ??= now();
        return now() - cleanupStart >= 119_000 ? hang(init) : inner(url, init);
      }
    );
    expect(result).toMatchObject({ ok: false, step: 'widen-org' });
    expect(lines.some(l => l.startsWith('CLEANUP failed') && l.includes('got no answer within 1s'))).toBe(true);
    expect(deployment.calls.filter(c => c.startsWith('withdraw '))).toEqual(['withdraw c1', 'withdraw c2']);
  });

  it.each<[Fault, StepName, Partial<SmokeConfig>]>([
    ['leaky-error', 'widen-org', {}],
    ['leaky-error', 'widen-org', { ownerToken: undefined }],
    ['leaky-comment', 'second-account-comment', {}],
    ['leaky-approve', 'widen-org', {}],
  ])('never prints a key or token, even when a %s echoes one (fails at %s)', async (fault, step, mode) => {
    const { result, lines } = await run(fakeDeployment({ faults: [fault] }), mode);
    expect(result).toMatchObject({ ok: false, step });
    const output = [...lines, JSON.stringify(result)].join('\n');
    for (const secret of [MCP_KEY, COMMENTER_KEY, OWNER_TOKEN]) expect(output).not.toContain(secret);
    expect(output).toContain('***');
  });
});
