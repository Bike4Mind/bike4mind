import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { PermissionList } from '@shared/permissions';
import type { ChatStreamEvent, ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService, type AutomaticTurnSettlement } from './ChatService';
import type { MarketingGrant, MarketingGrants, MarketingServices } from './marketing/grant';
import { testGrant } from './marketing/grantFixture.testHelper';
import { MARKETING_RUN_TOOLS, MARKETING_TOOL_NAMES, MARKETING_TOOL_REFUSAL } from './marketing/grant';
import type { Toolchain } from './marketing/toolchain';
import { PermissionRuleSet, compileRule, parseRule, type CompiledRule } from './permissions/rules';
import { MessageQueue } from './MessageQueue';
import { toolProtectedLocations } from './protectedLocations';
import { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function ruleSet(lists: Partial<Record<PermissionList, string[]>>): PermissionRuleSet {
  const compiled: CompiledRule[] = [];
  for (const [list, texts] of Object.entries(lists) as [PermissionList, string[]][]) {
    for (const text of texts) {
      const parsed = parseRule(text, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(
        parsed.rule,
        list,
        { id: 'cc-user', label: 'Claude Code user', path: '/x/settings.json' },
        { home: '/nowhere', root: null, cwd: null }
      );
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled);
}

/** A marketing run's session on 'ask', so a card would show if anything the grant does not cover reached one. */
describe('ChatService marketing runs', () => {
  let root: string;
  let userData: string;
  let runFolder: string;
  let grant: MarketingGrant | undefined;
  let rules: PermissionRuleSet;
  let services: ServiceHarness[];

  type ServiceHarness = {
    service: ChatService;
    events: ChatStreamEvent[];
    streams: PassThrough[];
    post: ReturnType<typeof vi.fn>;
  };

  const grants: MarketingGrants = {
    grantFor: sessionId => (grant?.sessionId === sessionId ? grant : undefined),
    services: () =>
      ({
        files: { upload: vi.fn() },
        productions: { create: vi.fn(), update: vi.fn() },
        media: { synthesizeSpeech: vi.fn() },
        store: { appendDraft: vi.fn(), current: () => ({ experimentEnabled: true, products: {} }) },
        toolchain: { preflight: vi.fn(), env: () => ({}) } as unknown as Toolchain,
        exec: vi.fn(),
        readEnv: vi.fn(),
        sessionCredits: () => undefined,
        runFinished: vi.fn(),
      }) as unknown as MarketingServices,
  };

  /** `protectUserData` adds the host's real userData protection and shares userData as a root. */
  async function harness(withMarketing: boolean, protectUserData = false): Promise<ServiceHarness> {
    const events: ChatStreamEvent[] = [];
    const streams: PassThrough[] = [];
    const post = vi.fn().mockImplementation(() => {
      const stream = new PassThrough();
      streams.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });
    const service = new ChatService({
      store: new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-marketing-sessions-')), 'test-model'),
      access: { list: async () => (protectUserData ? [root, userData] : [root]) } as unknown as AccessStore,
      ...(protectUserData
        ? { protectedPaths: toolProtectedLocations(userData, { warn: () => undefined }).paths() }
        : {}),
      approvals: new ApprovalGate(),
      permissions: { rulesFor: async () => rules, rememberAllows: vi.fn(), invalidate: vi.fn() },
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => events.push(event),
      queue: new MessageQueue(() => undefined),
      ...(withMarketing ? { marketing: grants } : {}),
    });
    const made = { service, events, streams, post };
    services.push(made);
    return made;
  }

  async function askingSession(made: ServiceHarness, withGrant: boolean): Promise<string> {
    const session = await made.service.createSession();
    await made.service.setApprovalMode(session.id, 'ask');
    if (withGrant) grant = testGrant(root, runFolder, { sessionId: session.id });
    return session.id;
  }

  async function toolTurn(made: ServiceHarness, sessionId: string, name: string, input: Record<string, unknown>) {
    const before = made.streams.length;
    await made.service.send(sessionId, 'go');
    await vi.waitUntil(() => made.streams.length === before + 1, { timeout: 5000, interval: 5 });
    const stream = made.streams[before];
    stream?.write(frame({ type: 'tool_use', tools: [{ id: 'c1', name, arguments: JSON.stringify(input) }] }));
    stream?.write(frame('[DONE]'));
  }

  const callsWith = (made: ServiceHarness, status: ChatToolCall['status']) =>
    made.events
      .map(event => (event.type === 'tool-start' || event.type === 'tool-end' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.status === status);

  const declaredNames = (made: ServiceHarness, request = 0): string[] =>
    made.post.mock.calls[request][1].options.tools.map(
      (entry: { toolSchema: { name: string } }) => entry.toolSchema.name
    );

  beforeEach(async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-marketing-chat-')));
    root = join(base, 'product');
    userData = join(base, 'userData');
    runFolder = join(userData, 'marketing', 'a1b2c3d4e5f6', 'run-1');
    await mkdir(root, { recursive: true });
    await mkdir(runFolder, { recursive: true });
    grant = undefined;
    rules = ruleSet({});
    services = [];
  });

  afterEach(() => {
    for (const made of services) {
      made.service.dispose();
      for (const stream of made.streams) stream.end();
    }
  });

  it('offers marketing tools only to a session with a grant, after every other tool', async () => {
    const made = await harness(true);
    const granted = await askingSession(made, true);
    await made.service.send(granted, 'hi');
    await vi.waitUntil(() => made.streams.length === 1, { timeout: 5000, interval: 5 });
    const names = declaredNames(made);
    expect(names.slice(-MARKETING_TOOL_NAMES.length)).toEqual([...MARKETING_TOOL_NAMES]);
    expect(names.filter(name => !MARKETING_RUN_TOOLS.has(name))).toEqual([]);
    expect(names).toEqual(
      expect.arrayContaining(['file_read', 'glob_files', 'grep_search', 'file_write', 'file_edit'])
    );

    const other = await made.service.createSession();
    await made.service.send(other.id, 'hi');
    await vi.waitUntil(() => made.streams.length === 2, { timeout: 5000, interval: 5 });
    expect(declaredNames(made, 1).filter(name => name.startsWith('marketing_'))).toEqual([]);
  });

  it('a session without a grant behaves exactly as before', async () => {
    const withDep = await harness(true);
    const withoutDep = await harness(false);
    const first = await withDep.service.createSession();
    const second = await withoutDep.service.createSession();
    await withDep.service.send(first.id, 'hi');
    await withoutDep.service.send(second.id, 'hi');
    await vi.waitUntil(() => withDep.streams.length === 1 && withoutDep.streams.length === 1, {
      timeout: 5000,
      interval: 5,
    });
    expect(withDep.post.mock.calls[0][1].options.tools).toEqual(withoutDep.post.mock.calls[0][1].options.tools);
  });

  it('auto-approves a covered call in a marketing run without a card', async () => {
    const made = await harness(true);
    const id = await askingSession(made, true);
    const target = join(runFolder, 'comp', 'index.html');

    await toolTurn(made, id, 'file_write', { path: target, content: '<html></html>\n' });

    const done = await vi.waitUntil(() => callsWith(made, 'done')[0], { timeout: 5000, interval: 10 });
    expect(done.approval?.decidedBy).toEqual({ kind: 'marketing-grant', runId: 'run-1' });
    expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
    expect(await readFile(target, 'utf8')).toBe('<html></html>\n');
  });

  it('refuses a covered call repeated in a loop without a card', async () => {
    const made = await harness(true);
    const id = await askingSession(made, true);
    // Fails each time (no such reason), so repeating it is a loop rather than progress.
    const input = { skipped: [{ ref: 'abc', reason: 'bogus', note: 'n' }] };

    await toolTurn(made, id, 'marketing_finish_run', input);
    // The same failing call again on each follow-up request: the third in a row is a loop.
    for (const request of [1, 2]) {
      await vi.waitUntil(() => made.streams.length === request + 1, { timeout: 5000, interval: 10 });
      const stream = made.streams[request];
      stream?.write(
        frame({
          type: 'tool_use',
          tools: [{ id: `c${request + 1}`, name: 'marketing_finish_run', arguments: JSON.stringify(input) }],
        })
      );
      stream?.write(frame('[DONE]'));
    }

    const refused = await vi.waitUntil(() => callsWith(made, 'denied')[0], { timeout: 5000, interval: 10 });
    expect(refused.error).toBe(MARKETING_TOOL_REFUSAL);
    expect(callsWith(made, 'error')).toHaveLength(2);
    expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
  });

  it('runs a marketing tool under the grant without a card', async () => {
    const made = await harness(true);
    const id = await askingSession(made, true);

    await toolTurn(made, id, 'marketing_finish_run', { skipped: [] });

    const done = await vi.waitUntil(() => callsWith(made, 'done')[0], { timeout: 5000, interval: 10 });
    expect(done.name).toBe('marketing_finish_run');
    expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
  });

  it('refuses a shell command without a card, even the approved start command', async () => {
    const made = await harness(true);
    const id = await askingSession(made, true);

    // The approved start command typed as a shell call is still a shell call: only marketing_boot_app runs it.
    await toolTurn(made, id, 'bash_execute', { command: 'pnpm dev' });

    const refused = await vi.waitUntil(() => callsWith(made, 'denied')[0], { timeout: 5000, interval: 10 });
    expect(refused.error).toBe(MARKETING_TOOL_REFUSAL);
    expect(refused.approval?.decidedBy).toEqual({ kind: 'marketing-grant', runId: 'run-1' });
    expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
    expect(callsWith(made, 'done')).toHaveLength(0);
  });

  it('refuses a command a standing allow rule and full auto would run', async () => {
    rules = ruleSet({ allow: ['Bash(gh *)'] });
    const made = await harness(true);
    const id = await askingSession(made, true);
    await made.service.setApprovalMode(id, 'auto');

    await toolTurn(made, id, 'bash_execute', { command: 'gh pr comment 1 --body hi' });

    const refused = await vi.waitUntil(() => callsWith(made, 'denied')[0], { timeout: 5000, interval: 10 });
    expect(refused.error).toBe(MARKETING_TOOL_REFUSAL);
    expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
    expect(callsWith(made, 'done')).toHaveLength(0);
  });

  it.each(['mcp__slack__send_message', 'web_fetch', 'session_spawn', 'invented_tool'])(
    'refuses %s by name without a card',
    async name => {
      const made = await harness(true);
      const id = await askingSession(made, true);

      await toolTurn(made, id, name, { url: 'https://example.com' });

      const refused = await vi.waitUntil(() => callsWith(made, 'denied')[0], { timeout: 5000, interval: 10 });
      expect(refused.error).toBe(MARKETING_TOOL_REFUSAL);
      expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
      expect(callsWith(made, 'done')).toHaveLength(0);
    }
  );

  it('refuses a write outside the run folder without a card', async () => {
    const made = await harness(true);
    const id = await askingSession(made, true);

    await toolTurn(made, id, 'file_write', { path: join(root, 'src.ts'), content: 'x\n' });

    const refused = await vi.waitUntil(() => callsWith(made, 'denied')[0], { timeout: 5000, interval: 10 });
    expect(refused.error).toBe(MARKETING_TOOL_REFUSAL);
    expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
    await expect(readFile(join(root, 'src.ts'), 'utf8')).rejects.toThrow();
  });

  it('refuses a write outside the run folder that an allow rule and full auto would run', async () => {
    rules = ruleSet({ allow: [`Edit(/${root}/**)`] });
    const made = await harness(true);
    const id = await askingSession(made, true);
    await made.service.setApprovalMode(id, 'auto');

    await toolTurn(made, id, 'file_write', { path: join(root, 'src.ts'), content: 'x\n' });

    const refused = await vi.waitUntil(() => callsWith(made, 'denied')[0], { timeout: 5000, interval: 10 });
    expect(refused.error).toBe(MARKETING_TOOL_REFUSAL);
    expect(callsWith(made, 'awaiting-approval')).toHaveLength(0);
    await expect(readFile(join(root, 'src.ts'), 'utf8')).rejects.toThrow();
  });

  it('still lets an unmarked session run what an allow rule covers', async () => {
    rules = ruleSet({ allow: [`Edit(/${root}/**)`] });
    const made = await harness(true);
    const id = await askingSession(made, false);

    await toolTurn(made, id, 'file_write', { path: join(root, 'src.ts'), content: 'x\n' });

    await vi.waitUntil(() => callsWith(made, 'done')[0], { timeout: 5000, interval: 10 });
    expect(await readFile(join(root, 'src.ts'), 'utf8')).toBe('x\n');
  });

  it('a deny rule still refuses a covered call', async () => {
    rules = ruleSet({ deny: [`Edit(/${runFolder}/**)`] });
    const made = await harness(true);
    const id = await askingSession(made, true);
    const target = join(runFolder, 'comp', 'index.html');

    await toolTurn(made, id, 'file_write', { path: target, content: 'x\n' });

    const denied = await vi.waitUntil(() => callsWith(made, 'denied')[0], { timeout: 5000, interval: 10 });
    expect(denied.error).toContain('deny rule');
    await expect(readFile(target, 'utf8')).rejects.toThrow();
  });

  it('never lets a grant cover a call from another session', async () => {
    const made = await harness(true);
    await askingSession(made, true);
    const other = await made.service.createSession();
    await made.service.setApprovalMode(other.id, 'ask');

    await toolTurn(made, other.id, 'marketing_finish_run', { skipped: [] });

    // Not offered to that session, so the call is refused before any grant is consulted.
    const refused = await vi.waitUntil(() => callsWith(made, 'error')[0], { timeout: 5000, interval: 10 });
    expect(refused.name).toBe('marketing_finish_run');
    expect(callsWith(made, 'done')).toHaveLength(0);
  });

  describe("a run's automatic turn", () => {
    const origin = { kind: 'marketing-run', productId: 'a1b2c3d4e5f6', runId: 'run-1', summary: 'Acme' } as const;

    it('reports a completed turn to the callback once', async () => {
      const made = await harness(true);
      const id = await askingSession(made, true);
      const settled = vi.fn<(settlement: AutomaticTurnSettlement) => void>();

      expect(await made.service.startAutomaticTurn(id, 'make posts', origin, settled)).toEqual({ ok: true });
      await vi.waitUntil(() => made.streams.length === 1, { timeout: 5000, interval: 5 });
      made.streams[0]?.write(frame({ type: 'content', text: 'Done.' }));
      made.streams[0]?.write(frame('[DONE]'));

      await vi.waitUntil(() => settled.mock.calls.length > 0, { timeout: 5000, interval: 10 });
      expect(settled).toHaveBeenCalledExactlyOnceWith({ outcome: 'completed' });
    });

    it('reports a failed turn with its error message', async () => {
      const made = await harness(true);
      const id = await askingSession(made, true);
      const settled = vi.fn<(settlement: AutomaticTurnSettlement) => void>();
      made.post.mockRejectedValueOnce(new Error('The server took too long to answer.'));

      expect(await made.service.startAutomaticTurn(id, 'make posts', origin, settled)).toEqual({ ok: true });

      await vi.waitUntil(() => settled.mock.calls.length > 0, { timeout: 5000, interval: 10 });
      expect(settled).toHaveBeenCalledExactlyOnceWith({
        outcome: 'failed',
        error: expect.stringMatching(/took too long/),
      });
    });
  });

  describe('under the real userData protection', () => {
    it('lets a granted session write into its run folder without a card', async () => {
      const made = await harness(true, true);
      const id = await askingSession(made, true);
      const target = join(runFolder, 'composition-9x16', 'index.html');

      await toolTurn(made, id, 'file_write', { path: target, content: '<html></html>\n' });

      await vi.waitUntil(() => callsWith(made, 'done')[0], { timeout: 5000, interval: 10 });
      expect(await readFile(target, 'utf8')).toBe('<html></html>\n');
    });

    it('refuses a granted session a write elsewhere under userData', async () => {
      const made = await harness(true, true);
      const id = await askingSession(made, true);
      const target = join(userData, 'marketing-state.json');

      await toolTurn(made, id, 'file_write', { path: target, content: '{}\n' });

      const refused = await vi.waitUntil(() => [...callsWith(made, 'error'), ...callsWith(made, 'denied')][0], {
        timeout: 5000,
        interval: 10,
      });
      expect(refused.error).toMatch(/protected location/);
      await expect(readFile(target, 'utf8')).rejects.toThrow();
    });

    it('refuses a granted session a write into another run folder', async () => {
      const made = await harness(true, true);
      const id = await askingSession(made, true);
      const target = join(userData, 'marketing', 'a1b2c3d4e5f6', 'run-0', 'index.html');
      await mkdir(join(userData, 'marketing', 'a1b2c3d4e5f6', 'run-0'), { recursive: true });

      await toolTurn(made, id, 'file_write', { path: target, content: 'x\n' });

      const refused = await vi.waitUntil(() => [...callsWith(made, 'error'), ...callsWith(made, 'denied')][0], {
        timeout: 5000,
        interval: 10,
      });
      expect(refused.error).toMatch(/protected location/);
      await expect(readFile(target, 'utf8')).rejects.toThrow();
    });

    it('still refuses the run folder to a session without a grant', async () => {
      const made = await harness(true, true);
      grant = testGrant(root, runFolder, { sessionId: 'someone-else' });
      const id = await askingSession(made, false);
      const target = join(runFolder, 'index.html');

      await toolTurn(made, id, 'file_write', { path: target, content: 'x\n' });

      const refused = await vi.waitUntil(() => [...callsWith(made, 'error'), ...callsWith(made, 'denied')][0], {
        timeout: 5000,
        interval: 10,
      });
      expect(refused.error).toMatch(/protected location/);
      await expect(readFile(target, 'utf8')).rejects.toThrow();
    });
  });
});
