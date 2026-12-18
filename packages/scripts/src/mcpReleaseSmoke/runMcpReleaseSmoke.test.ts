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
  | 'leaky-error';

/** An in-memory hosted MCP deployment: the live-artifact tools, the confirmation API and the viewer comment route. */
function fakeDeployment({
  faults = [],
  decision = 'approved',
  pendingPolls = 0,
}: { faults?: Fault[]; decision?: string; pendingPolls?: number } = {}) {
  const has = (f: Fault) => faults.includes(f);
  const page = { id: 'pg1', visibility: 'private', sha: 'sha-v1', live: true, previous: [] as string[] };
  const comments: { id: string; thread_root_id: string | null; resolved: boolean; anchor: string }[] = [];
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
    get_live_artifact: () =>
      page.live || has('still-readable')
        ? done({ public_id: page.id, visibility: page.visibility, sha256_index: page.sha })
        : toolError('No such page.'),
    list_live_artifact_comments: a => {
      if (has('inbox-empty') && !a.page) return done({ comments: [], next_cursor: null });
      return done({
        comments: comments.map(c => ({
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
          comments.push({ id: `r${++seq}`, thread_root_id: String(a.comment_id), resolved: false, anchor: '' })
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
      comments.push({ id: 'cm1', thread_root_id: null, resolved: false, anchor: body.anchor.elementText });
      return json(201, { id: 'cm1' });
    }
    const m = /^\/api\/v1\/mcp-confirmations\/([^/]+)(\/approve)?$/.exec(pathname);
    if (m) {
      const row = confirmations.get(m[1]);
      if (!row) return json(404, { error: 'No such action' });
      if (m[2]) {
        if (auth !== `Bearer ${OWNER_TOKEN}`) return json(401, { error: 'jwt only' });
        row.status = decision;
        if (decision === 'approved') row.apply();
        calls.push('approve');
        return json(200, { id: m[1], status: row.status });
      }
      if (auth !== `Bearer ${MCP_KEY}`) return json(401, { error: 'bad key' });
      // The person on the confirm page answers after `pendingPolls` polls.
      if (row.status === 'pending' && row.polls++ >= pendingPolls) {
        row.status = decision;
        if (decision === 'approved') row.apply();
      }
      return json(200, { id: m[1], status: row.status });
    }
    return json(404, { error: 'not found' });
  };

  return { fetch: fetchImpl as typeof fetch, calls, page };
}

function run(deployment: ReturnType<typeof fakeDeployment>, overrides: Partial<SmokeConfig> = {}) {
  const lines: string[] = [];
  let clock = 0;
  const config: SmokeConfig = {
    baseUrl: 'https://app.test',
    mcpKey: MCP_KEY,
    commenterKey: COMMENTER_KEY,
    ownerToken: OWNER_TOKEN,
    confirmTimeoutMs: 10_000,
    pollIntervalMs: 1_000,
    nonce: NONCE,
    ...overrides,
  };
  const result = runMcpReleaseSmoke(config, {
    fetch: deployment.fetch,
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

  it('fails the step when nobody approves before the timeout', async () => {
    const { result } = await run(fakeDeployment({ pendingPolls: 1_000 }), { ownerToken: undefined });
    expect(result).toMatchObject({
      ok: false,
      step: 'widen-org',
      reason: expect.stringMatching(/not approved within/),
    });
  });

  it('unpublishes the page after a failure midway', async () => {
    const deployment = fakeDeployment({ faults: ['comment-refused'] });
    const { lines } = await run(deployment);
    expect(lines).toContain('CLEANUP unpublishing pg1');
    expect(deployment.page.live).toBe(false);
  });

  it('never prints a key or token, even when an error echoes one', async () => {
    for (const mode of [{}, { ownerToken: undefined }]) {
      const { result, lines } = await run(fakeDeployment({ faults: ['leaky-error'] }), mode);
      expect(result).toMatchObject({ ok: false, step: 'widen-org' });
      const output = [...lines, JSON.stringify(result)].join('\n');
      for (const secret of [MCP_KEY, COMMENTER_KEY, OWNER_TOKEN]) expect(output).not.toContain(secret);
      expect(output).toContain('***');
    }
  });
});
