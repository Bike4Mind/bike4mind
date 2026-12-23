/**
 * The hosted MCP server's release smoke run: nine ordered steps through the live-artifact tools against a real
 * deployment, as an MCP client would make them (JSON-RPC over POST /mcp). Pure apart from the injected fetch, sleep,
 * clock and log, so runMcpReleaseSmoke.test.ts drives it with fakes; smoke-mcp-release.ts is the entry point.
 *
 * Each action the key's exposure ceiling holds back (widen, republish, comment writes, restore, unpublish) answers
 * needs_confirmation, and the run resolves it one of two ways: `interactive` prints the confirm page URL and polls
 * the key's GET /api/v1/mcp-confirmations/{id} until a person answers it there; `token` approves it through
 * POST .../approve with a signed-in owner's access token. Secrets travel only in Authorization headers.
 */

/** The run's User-Agent client name; report:mcp-usage leaves these keys out (mcpUsageMetrics SMOKE_MCP_CLIENT). */
export const SMOKE_USER_AGENT = 'b4m-mcp/release-smoke/1';

export const STEPS = [
  'connect',
  'publish-private',
  'widen-org',
  'second-account-comment',
  'inbox-shows-comment',
  'republish-edits',
  'reply-and-resolve',
  'restore',
  'unpublish',
] as const;
export type StepName = (typeof STEPS)[number];

const REQUIRED_TOOLS = [
  'publish_live_artifact',
  'update_live_artifact',
  'get_live_artifact',
  'list_live_artifact_comments',
  'reply_to_live_artifact_comment',
  'unpublish_live_artifact',
];

export interface SmokeConfig {
  baseUrl: string;
  /** MCP key of the page owner, with an exposure ceiling below organization. */
  mcpKey: string;
  /** API key (artifacts:publish) of a second account in the owner's organization. */
  commenterKey: string;
  /** Id of the organization both accounts belong to; the page is published at organization tier under it. */
  orgId: string;
  /** A signed-in owner's access token: confirmations are approved through the API instead of by a person. */
  ownerToken?: string;
  confirmTimeoutMs: number;
  pollIntervalMs: number;
  /** Longest wait for any one HTTP answer (ms). Default REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number;
  /** Unique per run; marks the page title, its anchor text and its edits. */
  nonce: string;
}

export interface SmokeDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

export type SmokeResult = { ok: true } | { ok: false; step: StepName; reason: string };

class StepFailure extends Error {}

const fail = (reason: string): never => {
  throw new StepFailure(reason);
};

type Structured = { status?: string; job?: string; confirm_url?: string; result?: Record<string, unknown> };
type ToolAnswer = { structured: Structured; text: string; isError: boolean };
type Confirmation = { status: string; error_code?: string | null; error?: string | null };

// get_live_artifact's wording for a 404 (mcp-server liveArtifacts/shared.ts describeFailure), or a 410's status.
const NOT_FOUND = /no such page|HTTP 410/;
// A failed run's cleanup (its unpublish and the requests behind it) gets this long in all, since the approval it
// waits for may have nobody there to give it. Each withdraw afterwards gets WITHDRAW_TIMEOUT_MS more.
const CLEANUP_TIMEOUT_MS = 2 * 60_000;
export const REQUEST_TIMEOUT_MS = 30_000;
const WITHDRAW_TIMEOUT_MS = 5_000;

const INDEX_HTML = (nonce: string, version: string) =>
  `<!DOCTYPE html><html><head><title>MCP release smoke ${nonce}</title></head><body>` +
  `<h1 id="anchor">${nonce}</h1><p id="version">${version}-${nonce}</p></body></html>`;

export async function runMcpReleaseSmoke(config: SmokeConfig, deps: SmokeDeps): Promise<SmokeResult> {
  const { baseUrl, nonce } = config;
  const secrets = [config.mcpKey, config.commenterKey, config.ownerToken].filter((s): s is string => !!s);
  const redact = (text: string) => secrets.reduce((t, s) => t.split(s).join('***'), text);
  const log = (line: string) => deps.log(redact(line));
  let rpcId = 0;
  // Confirmations asked for and not yet settled; a failed run withdraws them so none is left waiting.
  const pendingConfirmations = new Set<string>();
  const requestTimeoutMs = config.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  // Set when cleanup starts; every request after it is bounded by what is left of CLEANUP_TIMEOUT_MS.
  let cleanupDeadline: number | undefined;

  function cleanupLeft(): number {
    if (cleanupDeadline === undefined) return Infinity;
    const left = cleanupDeadline - deps.now();
    return left > 0 ? left : fail(`the ${CLEANUP_TIMEOUT_MS / 1000}s cleanup budget is spent`);
  }

  async function http(
    path: string,
    init: { method: string; token: string; body?: unknown; mcp?: boolean; timeoutMs?: number }
  ) {
    const timeoutMs = init.timeoutMs ?? Math.min(requestTimeoutMs, cleanupLeft());
    let raw: string;
    let res: Response;
    try {
      res = await deps.fetch(`${baseUrl}${path}`, {
        method: init.method,
        headers: {
          authorization: `Bearer ${init.token}`,
          'user-agent': SMOKE_USER_AGENT,
          ...(init.body !== undefined && { 'content-type': 'application/json' }),
          ...(init.mcp && { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' }),
        },
        ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await res.text();
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        fail(`${init.method} ${path} got no answer within ${Math.ceil(timeoutMs / 1000)}s`);
      }
      throw error;
    }
    let json: unknown;
    try {
      // A streamable HTTP server may answer as one SSE event.
      const data = raw.startsWith('event:') || raw.startsWith('data:') ? /^data: ?(.*)$/m.exec(raw)?.[1] : raw;
      json = data ? JSON.parse(data) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json };
  }

  async function rpc(method: string, params: Record<string, unknown>) {
    const { status, json } = await http('/mcp', {
      method: 'POST',
      token: config.mcpKey,
      mcp: true,
      body: { jsonrpc: '2.0', id: ++rpcId, method, params },
    });
    const body = json as { result?: Record<string, unknown>; error?: { message?: string } } | undefined;
    if (status !== 200 || !body)
      fail(`${method} answered HTTP ${status}${body?.error ? `: ${body.error.message}` : ''}`);
    if (body!.error) fail(`${method} failed: ${body!.error.message ?? 'JSON-RPC error'}`);
    return body!.result ?? {};
  }

  async function tool(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    const result = await rpc('tools/call', { name, arguments: args });
    const content = (result.content as { type: string; text?: string }[] | undefined) ?? [];
    return {
      structured: (result.structuredContent as Structured | undefined) ?? {},
      text: content.map(c => c.text ?? '').join(' '),
      isError: result.isError === true,
    };
  }

  /** A tool call that must succeed, approving its confirmation if it asks for one. */
  async function act(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<ToolAnswer & { confirmed?: Confirmation }> {
    const answer = await tool(name, args);
    if (answer.isError) fail(`${name}: ${answer.text}`);
    if (answer.structured.status !== 'needs_confirmation') return answer;
    return { ...answer, confirmed: await confirm(name, answer.structured, timeoutMs) };
  }

  async function confirm(
    name: string,
    { job, confirm_url }: Structured,
    timeoutMs = config.confirmTimeoutMs
  ): Promise<Confirmation> {
    const id = /^confirmation:(.+)$/.exec(job ?? '')?.[1];
    if (!id || !confirm_url) return fail(`${name} asked for confirmation without a confirmation job`);
    const path = `/api/v1/mcp-confirmations/${encodeURIComponent(id)}`;
    pendingConfirmations.add(id);
    let settled: Confirmation;
    if (config.ownerToken) {
      const { status, json } = await http(`${path}/approve`, { method: 'POST', token: config.ownerToken });
      if (status !== 200) fail(`approving ${name} answered HTTP ${status}`);
      settled = json as Confirmation;
    } else {
      log(`ACTION approve ${name} at ${confirm_url}`);
      const deadline = deps.now() + timeoutMs;
      for (;;) {
        const { status, json } = await http(path, { method: 'GET', token: config.mcpKey });
        if (status !== 200) fail(`reading the ${name} confirmation answered HTTP ${status}`);
        settled = json as Confirmation;
        if (settled.status !== 'pending' && settled.status !== 'executing') break;
        if (deps.now() >= deadline) fail(`${name} was not approved within ${timeoutMs / 1000}s`);
        await deps.sleep(config.pollIntervalMs);
      }
    }
    pendingConfirmations.delete(id);
    if (settled!.status !== 'approved') {
      fail(`${name} confirmation ended ${settled!.status}${settled!.error_code ? ` (${settled!.error_code})` : ''}`);
    }
    return settled!;
  }

  const getPage = async (page: string) => (await act('get_live_artifact', { page })).structured.result ?? {};

  type Comment = { id: string; thread_root_id: string | null; resolved: boolean; untrusted_anchor_text: string | null };
  const pageComments = async (page: string) =>
    ((await act('list_live_artifact_comments', { page, limit: 100 })).structured.result?.comments as Comment[]) ?? [];

  // Run state, shared by the steps.
  let publicId: string | undefined;
  let originalSha: string | undefined;
  let commentId: string | undefined;
  let commentCreatedAt: string | undefined;
  let unpublished = false;

  const steps: Record<StepName, () => Promise<void>> = {
    async connect() {
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'release-smoke', version: '1' },
      });
      const names = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await rpc('tools/list', cursor ? { cursor } : {});
        for (const t of (page.tools as { name: string }[] | undefined) ?? []) names.add(t.name);
        cursor = page.nextCursor as string | undefined;
      } while (cursor);
      const missing = REQUIRED_TOOLS.filter(t => !names.has(t));
      if (missing.length) fail(`the key does not see ${missing.join(', ')}`);
    },

    async 'publish-private'() {
      const { structured, confirmed } = await act('publish_live_artifact', {
        title: `MCP release smoke ${nonce}`,
        files: [{ path: 'index.html', content: INDEX_HTML(nonce, 'v1') }],
        tier: 'organization',
        scope_id: config.orgId,
      });
      if (confirmed) fail('a private first publish asked for confirmation: is the key ceiling private?');
      const result = structured.result ?? {};
      publicId = result.public_id as string;
      originalSha = result.sha256_index as string;
      if (!publicId || !originalSha) fail('the publish answer carries no public_id or sha256_index');
      if (result.visibility !== 'private') fail(`the page published as ${String(result.visibility)}, not private`);
      log(`  page ${publicId}`);
    },

    async 'widen-org'() {
      const { confirmed } = await act('update_live_artifact', {
        page: publicId,
        visibility: 'organization',
        comment_policy: 'open',
      });
      if (!confirmed) fail('widening to organization did not ask for confirmation: is the key ceiling private?');
      const page = await getPage(publicId!);
      if (page.visibility !== 'organization') fail(`the page is ${String(page.visibility)} after approval`);
    },

    async 'second-account-comment'() {
      const { status, json } = await http(`/api/publish/annotations/${encodeURIComponent(publicId!)}`, {
        method: 'POST',
        token: config.commenterKey,
        body: { body: `Release smoke comment ${nonce}`, anchor: { x: 0.5, y: 0.1, elementText: nonce } },
      });
      const { error, createdAt } = (json as { error?: string; createdAt?: string } | undefined) ?? {};
      if (status !== 201) fail(`the second account's comment answered HTTP ${status}${error ? `: ${error}` : ''}`);
      if (!createdAt || Number.isNaN(Date.parse(createdAt))) fail('the comment answer carries no createdAt');
      commentCreatedAt = createdAt;
    },

    async 'inbox-shows-comment'() {
      // The inbox lists the oldest change first, so `since` keeps the owner's older comments out of the way. It comes
      // from the server's own timestamp, so a skewed local clock cannot skip the comment.
      const since = new Date(Date.parse(commentCreatedAt!) - 1000).toISOString();
      for (let attempt = 0; attempt < 5; attempt++) {
        const { structured } = await act('list_live_artifact_comments', { since, limit: 100 });
        const comments = (structured.result?.comments as (Comment & { page?: { public_id: string } })[]) ?? [];
        const hit = comments.find(c => c.page?.public_id === publicId && c.untrusted_anchor_text === nonce);
        if (hit) {
          commentId = hit.id;
          return;
        }
        await deps.sleep(config.pollIntervalMs);
      }
      fail('the inbox has no comment anchored to the run nonce');
    },

    async 'republish-edits'() {
      const { structured, confirmed } = await act('publish_live_artifact', {
        page: publicId,
        edits: [{ path: 'index.html', old_text: `v1-${nonce}`, new_text: `v2-${nonce}` }],
      });
      if (!confirmed && structured.result?.verified !== true) fail('the republish answer is not verified');
      const sha = (await getPage(publicId!)).sha256_index;
      if (!sha || sha === originalSha) fail('the page sha256_index did not change after the republish');
    },

    async 'reply-and-resolve'() {
      await act('reply_to_live_artifact_comment', {
        page: publicId,
        comment_id: commentId,
        reply: `Release smoke reply ${nonce}`,
        resolve: true,
      });
      // A confirmed reply posts but leaves the resolve to a second call (replyComment.ts notes).
      let comments = await pageComments(publicId!);
      if (!comments.find(c => c.id === commentId)?.resolved) {
        await act('reply_to_live_artifact_comment', { page: publicId, comment_id: commentId, resolve: true });
        comments = await pageComments(publicId!);
      }
      if (!comments.some(c => c.thread_root_id === commentId)) fail('no reply is threaded under the comment');
      if (!comments.find(c => c.id === commentId)?.resolved) fail('the comment is still open');
    },

    async restore() {
      await act('update_live_artifact', { page: publicId, restore_version: 'previous' });
      const sha = (await getPage(publicId!)).sha256_index;
      if (sha !== originalSha) fail("the restored page's sha256_index does not match the first publish");
    },

    async unpublish() {
      const { confirmed } = await act('unpublish_live_artifact', { page: publicId });
      if (!confirmed) fail('unpublish did not ask for confirmation');
      unpublished = true;
      const after = await tool('get_live_artifact', { page: publicId });
      if (!after.isError) fail('the page can still be read after unpublish');
      // Only not-found proves the page is gone; a 5xx or a refusal proves nothing.
      if (!NOT_FOUND.test(after.text))
        fail(`reading the page after unpublish failed for another reason: ${after.text}`);
    },
  };

  async function withdrawPending() {
    for (const id of pendingConfirmations) {
      pendingConfirmations.delete(id);
      try {
        const { status } = await http(`/api/v1/mcp-confirmations/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          token: config.mcpKey,
          timeoutMs: Math.min(requestTimeoutMs, WITHDRAW_TIMEOUT_MS),
        });
        log(`CLEANUP withdrew confirmation ${id}: HTTP ${status}`);
      } catch (error) {
        log(`CLEANUP could not withdraw confirmation ${id}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }

  let current: StepName = STEPS[0];
  try {
    for (const name of STEPS) {
      current = name;
      await steps[name]();
      log(`PASS ${name}`);
    }
    return { ok: true };
  } catch (error) {
    const reason = redact(error instanceof Error ? error.message : String(error));
    log(`FAIL ${current}: ${reason}`);
    cleanupDeadline = deps.now() + CLEANUP_TIMEOUT_MS;
    await withdrawPending();
    if (publicId && !unpublished) {
      try {
        log(`CLEANUP unpublishing ${publicId}${config.ownerToken ? '' : ' (needs the owner to approve it)'}`);
        await act('unpublish_live_artifact', { page: publicId }, Math.min(config.confirmTimeoutMs, cleanupLeft()));
      } catch (cleanup) {
        log(`CLEANUP failed, remove page ${publicId} by hand: ${cleanup instanceof Error ? cleanup.message : cleanup}`);
        await withdrawPending();
      }
    }
    return { ok: false, step: current, reason };
  }
}
