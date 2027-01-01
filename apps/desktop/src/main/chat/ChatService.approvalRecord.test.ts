import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { RUN_HERE_PREAMBLE } from '@shared/runHere';
import type { ChatApprovalMode, ChatMessage, ChatStreamEvent, ChatToolCall } from '@shared/chat';
import {
  OUTBOUND_WRITE_RULE,
  OUTSIDE_SANDBOX_RULE,
  SANDBOX_ESCAPE_RULE,
  type PermissionList,
} from '@shared/permissions';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ChatService } from './ChatService';
import { SessionStore } from './SessionStore';
import { CapabilityLedger } from './capabilities/CapabilityLedger';
import { revokeSessionCapability } from './capabilities/approvalCapabilities';
import type { ApprovalLogEntry, ProxyRunLogEntry, SandboxRunLogEntry } from './permissions/ApprovalLog';
import { PermissionRuleStore } from './permissions/PermissionRuleStore';
import { summarizeApprovals } from './permissions/approvalSummary';
import { APPROVAL_REASON_CODES } from './permissions/approvalReasons';
import { CRITICALITY } from './permissions/criticalAsks';
import {
  DESKTOP_USER_SOURCE_ID,
  PermissionRuleSet,
  compileRule,
  parseRule,
  type CompiledRule,
  type RuleSource,
} from './permissions/rules';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';
import { bashBackground } from './tools/backgroundTools';
import { sandboxDenialRecord } from './tools/sandboxDenialRecord';
import { recordSessionWrite } from './tools/sessionScripts';
import { bashExecute } from './tools/shellTools';
import * as shellScanner from './tools/shellScan';
import type { BrowserPage, BrowserProvider } from './tools/types';

const signedInPage = {
  currentUrl: () => 'about:blank',
  frameUrls: () => [],
  navigate: async (url: string) => ({ url, title: 'Mail' }),
  snapshot: async () => ({
    url: 'https://mail.example.com/',
    title: 'Mail',
    text: '[1] button "Add"',
    truncated: false,
  }),
  drainEvents: () => [],
  settle: async () => undefined,
  close: async () => undefined,
  stop: () => undefined,
} as unknown as BrowserPage;

const host = vi.hoisted(() => ({ shellSandbox: false, sandboxAvailable: true, sandboxNetwork: false }));
vi.mock('./tools/sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./tools/sandbox')>()),
  sandboxAvailable: () => host.sandboxAvailable,
  protectedPlacesCreatable: () => false,
}));

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

const CLAUDE_CODE_USER: RuleSource = { id: 'cc-user', label: 'Claude Code user', path: '/x/settings.json' };

function ruleSet(
  lists: Partial<Record<PermissionList, string[]>>,
  source: RuleSource = CLAUDE_CODE_USER,
  native = true
): PermissionRuleSet {
  const compiled: CompiledRule[] = [];
  for (const [list, texts] of Object.entries(lists) as [PermissionList, string[]][]) {
    for (const text of texts) {
      const parsed = parseRule(text, { native, list: list as PermissionList });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, list, source, { home: '/nowhere', root: null, cwd: null });
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled);
}

/**
 * The decision record on a gated call: who let it run or stopped it, kept on the settled row and
 * appended to the approval log, so a stop or a quit never reads as the user saying no.
 */
describe('ChatService approval record', () => {
  let service: ChatService;
  let store: SessionStore;
  let approvals: ApprovalGate;
  let capabilities: CapabilityLedger;
  let events: ChatStreamEvent[];
  let streams: PassThrough[];
  let root: string;
  let rules: PermissionRuleSet;
  let logged: ApprovalLogEntry[];
  let proxyRuns: ProxyRunLogEntry[];
  let sandboxRuns: SandboxRunLogEntry[];
  let rememberAllows: Mock<(rules: readonly string[]) => Promise<void>>;

  const calls = (id: string, status: ChatToolCall['status']): ChatToolCall[] =>
    events
      .map(event => (event.type === 'tool-start' || event.type === 'tool-end' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.id === id && call.status === status);

  const awaitCall = (id: string, status: ChatToolCall['status']) =>
    vi.waitUntil(() => calls(id, status)[0], { timeout: 5000, interval: 10 });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-record-')));
    await writeFile(join(root, 'notes.txt'), 'hello\n', 'utf8');
    approvals = new ApprovalGate();
    capabilities = new CapabilityLedger(join(root, 'capabilities.json'));
    rules = ruleSet({});
    logged = [];
    proxyRuns = [];
    sandboxRuns = [];
    const testProxyRuns = proxyRuns;
    const testSandboxRuns = sandboxRuns;
    rememberAllows = vi.fn<(rules: readonly string[]) => Promise<void>>().mockResolvedValue(undefined);
    const testRememberAllows = rememberAllows;
    vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    const testEvents: ChatStreamEvent[] = [];
    const testStreams: PassThrough[] = [];
    const testLogged = logged;
    events = testEvents;
    streams = testStreams;
    const post = vi.fn().mockImplementation(() => {
      const stream = new PassThrough();
      testStreams.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-record-sessions-')), 'test-model');
    service = new ChatService({
      store,
      access: { list: async () => [root] } as unknown as AccessStore,
      approvals,
      capabilities,
      permissions: {
        rulesFor: async () => rules,
        rememberAllows: rules => testRememberAllows(rules),
        invalidate: vi.fn(),
      },
      approvalLog: {
        append: async entry => {
          testLogged.push(entry);
        },
        appendProxyRun: async entry => {
          testProxyRuns.push(entry);
        },
        appendSandboxRun: async entry => {
          testSandboxRuns.push(entry);
        },
      },
      sandboxNetwork: { enabled: async () => host.sandboxNetwork, open: async () => null },
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => testEvents.push(event),
      shellSandbox: async () => host.shellSandbox,
      browser: {
        context: () => ({
          page: async () => signedInPage,
          tabs: () => [],
          newTab: async () => signedInPage,
          keepScreenshot: () => undefined,
          usesImportedCookies: (url: string) => new URL(url).hostname === 'mail.example.com',
        }),
        closeSession: async () => undefined,
      } as unknown as BrowserProvider,
    });
  });

  afterEach(() => {
    host.shellSandbox = false;
    host.sandboxAvailable = true;
    host.sandboxNetwork = false;
    service.dispose();
    for (const stream of streams) stream.end();
    vi.restoreAllMocks();
  });

  function useTool(stream: PassThrough, id: string, command: string, extra: Record<string, unknown> = {}): void {
    stream.write(
      frame({
        type: 'tool_use',
        tools: [{ id, name: 'bash_execute', arguments: JSON.stringify({ command, cwd: root, ...extra }) }],
      })
    );
    stream.write(frame('[DONE]'));
  }

  async function run(mode: ChatApprovalMode, command: string, extra?: Record<string, unknown>): Promise<string> {
    const created = await service.createSession();
    await service.setApprovalMode(created.id, mode);
    await service.send(created.id, 'go');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
    useTool(streams[0], 'c1', command, extra);
    return created.id;
  }

  describe('a call on the sandbox proxy route', () => {
    beforeEach(() => {
      host.shellSandbox = true;
      host.sandboxNetwork = true;
    });

    it('logs the decision when it is made, then what the call reached in a proxy-run line', async () => {
      let finishRun: (value: string) => void = () => undefined;
      vi.spyOn(bashExecute, 'run').mockImplementation(
        (_input, context) =>
          new Promise<string>(resolve => {
            finishRun = value => {
              context.reportSandboxNetwork?.({ networkHosts: [{ host: 'api.github.com', allowed: true }] });
              resolve(value);
            };
          })
      );
      const sessionId = await run('auto', 'curl -sf https://api.example.com/x');
      await awaitCall('c1', 'running');

      // Written while the call still runs, so a quit now cannot lose the decision.
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0]).toMatchObject({ sessionId, sandboxRoute: 'proxy', callId: 'c1' });
      expect(proxyRuns).toEqual([]);

      finishRun('ok');
      await awaitCall('c1', 'done');
      await vi.waitUntil(() => proxyRuns.length === 1, { timeout: 5000, interval: 5 });
      expect(proxyRuns[0]).toMatchObject({
        event: 'proxy-run',
        sessionId,
        callId: 'c1',
        tool: 'bash_execute',
        networkHosts: [{ host: 'api.github.com', allowed: true }],
      });
      expect(proxyRuns[0]?.proxyFallback).toBeUndefined();
      expect(logged).toHaveLength(1);
    });

    it('puts the hosts the proxy refused on the settled row of a project chat, for its allow action', async () => {
      vi.spyOn(bashExecute, 'run').mockImplementation(async (_input, context) => {
        context.reportSandboxNetwork?.({
          networkHosts: [
            { host: 'api.github.com', allowed: true },
            { host: 'cdn.example.com', allowed: false },
            { host: 'xn--bcher-kva.example', allowed: false },
            { host: '10.0.0.1', allowed: false },
            // Listed, but its connection failed: adding it again could not help.
            { host: 'github.com', allowed: false },
          ],
          unlistedHosts: ['cdn.example.com', 'xn--bcher-kva.example', '10.0.0.1'],
        });
        return 'ok';
      });
      const created = await service.createCodeSession({ directory: root, branch: '', workspace: false });
      if (!created.ok) throw new Error('could not create the session');
      await service.setApprovalMode(created.session.id, 'auto');
      await service.send(created.session.id, 'go');
      await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
      useTool(streams[0], 'c1', 'curl -sf https://cdn.example.com/x');

      const settled = await awaitCall('c1', 'done');
      expect(settled.refusedHosts).toEqual(['cdn.example.com', 'xn--bcher-kva.example']);
      // Main checks the host against the stored row, so the field has to survive the save.
      await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
      streams[1].write(frame({ type: 'content', text: 'done', stopReason: 'end_turn' }));
      streams[1].write(frame('[DONE]'));
      await vi.waitUntil(() => events.some(event => event.type === 'done'), { timeout: 5000, interval: 10 });
      const stored = (await store.get(created.session.id))?.messages.flatMap(m => m.toolCalls ?? []);
      expect(stored?.find(call => call.id === 'c1')?.refusedHosts).toEqual([
        'cdn.example.com',
        'xn--bcher-kva.example',
      ]);
    });

    it('puts the refused hosts on the row of a call that failed after the proxy refused them', async () => {
      vi.spyOn(bashExecute, 'run').mockImplementation(async (_input, context) => {
        context.reportSandboxNetwork?.({
          networkHosts: [{ host: 'cdn.example.com', allowed: false }],
          unlistedHosts: ['cdn.example.com'],
        });
        throw new Error('curl failed');
      });
      const created = await service.createCodeSession({ directory: root, branch: '', workspace: false });
      if (!created.ok) throw new Error('could not create the session');
      await service.setApprovalMode(created.session.id, 'auto');
      await service.send(created.session.id, 'go');
      await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
      useTool(streams[0], 'c1', 'curl -sf https://cdn.example.com/x');

      const settled = await awaitCall('c1', 'error');
      expect(settled.refusedHosts).toEqual(['cdn.example.com']);
    });

    it('offers no allow action on a chat without a project, which has no project list', async () => {
      vi.spyOn(bashExecute, 'run').mockImplementation(async (_input, context) => {
        context.reportSandboxNetwork?.({
          networkHosts: [{ host: 'cdn.example.com', allowed: false }],
          unlistedHosts: ['cdn.example.com'],
        });
        return 'ok';
      });
      await run('auto', 'curl -sf https://cdn.example.com/x');
      const settled = await awaitCall('c1', 'done');
      expect(settled.refusedHosts).toBeUndefined();
    });

    it('logs the read grant with the decision, and each GitHub request with the run', async () => {
      const approval = bashExecute.approval;
      if (!approval) throw new Error('bash_execute has an approval step');
      vi.spyOn(bashExecute, 'approval').mockImplementation(async (input, context) => ({
        ...(await approval.call(bashExecute, input, context)),
        githubGrant: 'read',
      }));
      const github = {
        grant: 'read' as const,
        requests: [
          {
            method: 'GET',
            shape: '/repos/{owner}/{repo}/pulls/{n}',
            reason: 'read' as const,
            attached: true,
            status: 200,
          },
          {
            method: 'GET',
            shape: '/repos/{owner}/{repo}',
            reason: 'out-of-scope' as const,
            attached: false,
            status: 404,
          },
        ],
      };
      vi.spyOn(bashExecute, 'run').mockImplementation(async (_input, context) => {
        context.reportSandboxNetwork?.({
          networkHosts: [{ host: 'api.github.com', allowed: true }],
          fallback: 'login-withheld',
          github,
        });
        return 'failed';
      });
      await run('auto', 'curl -sf https://api.example.com/x');
      await awaitCall('c1', 'done');

      await vi.waitUntil(() => logged.length === 1 && proxyRuns.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0]).toMatchObject({ githubGrant: 'read' });
      expect(proxyRuns[0]).toMatchObject({ proxyFallback: 'login-withheld', github });
    });

    it('writes no proxy-run line for a call that reported nothing, and none off the route', async () => {
      host.sandboxNetwork = false;
      await run('auto', 'curl -sf https://api.example.com/x');
      await awaitCall('c1', 'done');
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0]?.sandboxRoute).toBe('network');
      expect(logged[0]?.callId).toBeUndefined();
      expect(proxyRuns).toEqual([]);
    });
  });

  describe('a call that ran in the full sandbox', () => {
    beforeEach(() => {
      host.shellSandbox = true;
    });

    it('logs the decision with its call id, then how the run ended in a sandbox-run line', async () => {
      vi.spyOn(bashExecute, 'run').mockImplementation(async (_input, context) => {
        context.reportSandboxRun?.({
          exitCode: 0,
          denialCount: 2,
          blockingDenialCount: 1,
          harmlessDenialCount: 1,
          denialFolders: ['~/.cache/turbo'],
          durationMs: 1200,
          unsandboxedRequested: true,
          keyHash: 'abc123',
        });
        return 'ok';
      });
      const sessionId = await run('auto', 'touch made.txt');
      await awaitCall('c1', 'done');
      await vi.waitUntil(() => sandboxRuns.length === 1 && logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0]).toMatchObject({ sessionId, sandboxed: true, callId: 'c1' });
      expect(sandboxRuns[0]).toMatchObject({
        event: 'sandbox-run',
        sessionId,
        callId: 'c1',
        tool: 'bash_execute',
        exitCode: 0,
        denialCount: 2,
        blockingDenialCount: 1,
        harmlessDenialCount: 1,
        denialFolders: ['~/.cache/turbo'],
        durationMs: 1200,
        unsandboxedRequested: true,
        keyHash: 'abc123',
      });
      expect(logged).toHaveLength(1);
    });

    it('leaves out an exit status and a count the run did not have', async () => {
      vi.spyOn(bashExecute, 'run').mockImplementation(async (_input, context) => {
        context.reportSandboxRun?.({
          exitCode: null,
          denialCount: null,
          blockingDenialCount: null,
          harmlessDenialCount: null,
          denialFolders: [],
          durationMs: 5,
          unsandboxedRequested: false,
          keyHash: 'abc123',
        });
        return 'ok';
      });
      await run('auto', 'touch made.txt');
      await vi.waitUntil(() => sandboxRuns.length === 1, { timeout: 5000, interval: 5 });
      expect(sandboxRuns[0]?.exitCode).toBeUndefined();
      expect(sandboxRuns[0]?.denialCount).toBeUndefined();
      expect(sandboxRuns[0]?.denialFolders).toBeUndefined();
      expect(sandboxRuns[0]?.blockingDenialCount).toBeUndefined();
      expect(sandboxRuns[0]).toMatchObject({ durationMs: 5, unsandboxedRequested: false });
    });

    it('writes no sandbox-run line for a call that reported nothing', async () => {
      await run('auto', 'touch made.txt');
      await awaitCall('c1', 'done');
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(sandboxRuns).toEqual([]);
    });
  });

  it('records a call the mode let through unasked', async () => {
    await run('full', 'touch made.txt');
    const done = await awaitCall('c1', 'done');
    expect(done.approval).toMatchObject({
      outcome: 'allowed',
      decidedBy: { kind: 'mode', mode: 'full' },
      asked: false,
    });
    expect(done.approval?.requestedAt).toBeUndefined();
  });

  it('records the allow rule that ran a call in Ask, and logs it', async () => {
    rules = ruleSet({ allow: ['Bash(touch:*)'] });
    const sessionId = await run('ask', 'touch made.txt');
    const done = await awaitCall('c1', 'done');
    expect(done.approval).toMatchObject({
      outcome: 'allowed',
      decidedBy: { kind: 'rule', rule: 'Bash(touch:*)', source: 'Claude Code user' },
      asked: false,
    });
    await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
    expect(logged[0]).toMatchObject({
      sessionId,
      mode: 'ask',
      tool: 'bash_execute',
      input: 'touch made.txt',
      patterns: ['touch *'],
      approval: done.approval,
    });
  });

  it('records the deny rule that refused a call', async () => {
    rules = ruleSet({ deny: ['Bash(touch:*)'] });
    await run('full', 'touch made.txt');
    const denied = await awaitCall('c1', 'denied');
    expect(denied.approval).toMatchObject({
      outcome: 'denied',
      decidedBy: { kind: 'rule', rule: 'Bash(touch:*)' },
      asked: false,
    });
  });

  it('records a click on "Allow once" with when the card was shown', async () => {
    await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision: 'once' });
    const done = await awaitCall('c1', 'done');
    expect(done.approval).toMatchObject({
      outcome: 'allowed',
      decidedBy: { kind: 'user', answer: 'once' },
      asked: true,
    });
    expect(done.approval?.requestedAt).toEqual(expect.any(String));
  });

  it('records "Allow in this chat", then the standing answer it leaves for the next call', async () => {
    await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision: 'always' });
    const first = await awaitCall('c1', 'done');
    expect(first.approval?.decidedBy).toEqual({ kind: 'user', answer: 'always' });

    await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
    useTool(streams[1], 'c2', 'touch made.txt');
    const second = await awaitCall('c2', 'done');
    expect(second.approval).toMatchObject({ outcome: 'allowed', decidedBy: { kind: 'chat-allowance' }, asked: false });
  });

  async function askedAndLogged(id: string): Promise<{ card: ChatToolCall; entry: ApprovalLogEntry }> {
    const card = await awaitCall(id, 'awaiting-approval');
    approvals.resolve(card.approvalId!, { decision: 'deny' });
    await awaitCall(id, 'denied');
    const entry = await vi.waitUntil(() => logged.find(each => each.approval.asked), { timeout: 5000, interval: 5 });
    return { card, entry };
  }

  /** Allows `git commit -m test` in this chat while commit.gpgSign is off, turns it on, then sends it again in `mode`. */
  async function signAfterAllowance(mode: 'auto' | 'full'): Promise<void> {
    execFileSync('git', ['init', '-q', root]);
    const configPath = join(root, '.git/config');
    await writeFile(configPath, '[core]\nrepositoryformatversion = 0\n[commit]\ngpgsign = false\n');
    const command = 'git commit -m test';
    const sessionId = await run('ask', command);
    const first = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(first.approvalId!, { decision: 'always' });
    await awaitCall('c1', 'done');
    expect(bashExecute.run).toHaveBeenCalledTimes(1);
    await writeFile(configPath, '[core]\nrepositoryformatversion = 0\n[commit]\ngpgsign = true\n');
    await service.setApprovalMode(sessionId, mode);
    await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
    useTool(streams[1], 'c2', command);
  }

  it('runs a signing commit in auto without asking, whatever the chat allowance covered', async () => {
    await signAfterAllowance('auto');
    const second = await awaitCall('c2', 'done');
    expect(second.approval).toMatchObject({ outcome: 'allowed', asked: false });
    expect(bashExecute.run).toHaveBeenCalledTimes(2);
  });

  it('runs a signing commit in full without asking, whatever the chat allowance covered', async () => {
    await signAfterAllowance('full');
    const second = await awaitCall('c2', 'done');
    expect(second.approval).toMatchObject({ outcome: 'allowed', asked: false });
    expect(bashExecute.run).toHaveBeenCalledTimes(2);
  });

  it('keeps grant changes without writing a use event for each authorized call', async () => {
    await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision: 'always' });
    await awaitCall('c1', 'done');
    const firstState = await capabilities.state();
    expect(firstState.grants).toHaveLength(1);
    expect(firstState.audit.map(event => event.type)).toEqual(['grant']);

    await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
    useTool(streams[1], 'c2', 'touch made.txt');
    await awaitCall('c2', 'done');
    expect(await capabilities.state()).toEqual(firstState);
  });

  it('runs ungated reads without reading or writing the capability ledger', async () => {
    const use = vi.spyOn(capabilities, 'use').mockRejectedValue(new Error('ledger unavailable'));
    const grant = vi.spyOn(capabilities, 'grant').mockRejectedValue(new Error('ledger unavailable'));
    const created = await service.createSession();
    await service.send(created.id, 'read the notes');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
    streams[0].write(
      frame({
        type: 'tool_use',
        tools: [{ id: 'read', name: 'file_read', arguments: JSON.stringify({ path: join(root, 'notes.txt') }) }],
      })
    );
    streams[0].write(frame('[DONE]'));
    const done = await awaitCall('read', 'done');
    expect(done.preview).toContain('hello');
    expect(use).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  it('logs a read refused inside the tool, before any approval step, as refused', async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'b4m-record-outside-')));
    await writeFile(join(outside, 'secret.txt'), 'x\n', 'utf8');
    const created = await service.createSession();
    await service.send(created.id, 'read it');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
    streams[0].write(
      frame({
        type: 'tool_use',
        tools: [{ id: 'read', name: 'file_read', arguments: JSON.stringify({ path: join(outside, 'secret.txt') }) }],
      })
    );
    streams[0].write(frame('[DONE]'));
    await awaitCall('read', 'denied');
    await vi.waitUntil(() => logged.some(entry => entry.tool === 'file_read'), { timeout: 5000, interval: 5 });
    const entry = logged.find(each => each.tool === 'file_read');
    expect(entry).toMatchObject({
      reasonCodes: ['outside-folders'],
      approval: { outcome: 'refused', asked: false },
    });
  });

  it('revokes the exact shell allowance recorded by the live approval path', async () => {
    const sessionId = await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision: 'always' });
    await awaitCall('c1', 'done');
    const [grant] = (await capabilities.state()).grants;
    expect(grant).toMatchObject({
      subject: { kind: 'session', sessionId, scopeKey: store.scopeKey() },
      capability: 'tool',
    });
    expect(grant.approvalKey).toEqual(expect.any(String));
    await capabilities.revoke(grant.id, entry => revokeSessionCapability(entry, approvals));

    await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
    useTool(streams[1], 'c2', 'touch made.txt');
    const askedAgain = await awaitCall('c2', 'awaiting-approval');
    approvals.resolve(askedAgain.approvalId!, { decision: 'deny' });
    await awaitCall('c2', 'denied');
  });

  it('tells the model the user declined only when the user did', async () => {
    await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision: 'deny' });
    const denied = await awaitCall('c1', 'denied');
    expect(denied.approval).toMatchObject({ outcome: 'denied', decidedBy: { kind: 'user', answer: 'deny' } });
    expect(denied.error).toContain('The user declined to run this');
  });

  it('passes the note a user denied with to the model, trimmed and capped', async () => {
    await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision: 'deny', note: `  just push, no PR ${'x'.repeat(600)}` });
    const denied = await awaitCall('c1', 'denied');
    expect(denied.error).toMatch(
      /^The user declined to run this and said: just push, no PR x+\nDo not run it again; follow their note\.$/
    );
    expect(denied.error!.length).toBeLessThan(600);
  });

  it('records a stop as closing the card, not as the user declining', async () => {
    const sessionId = await run('ask', 'touch made.txt');
    await awaitCall('c1', 'awaiting-approval');
    service.stop(sessionId);
    const denied = await awaitCall('c1', 'denied');
    expect(denied.approval).toMatchObject({
      outcome: 'denied',
      decidedBy: { kind: 'system', reason: 'stopped' },
      asked: true,
    });
    expect(denied.error).toBe('Not run: the reply was stopped before this was approved.');
    expect(denied.error).not.toContain('declined');
  });

  it('logs the mode the decision was made under, not the one stored by the time it is written', async () => {
    const get = store.get.bind(store);
    // The gate decides under 'full', while the session as read back for its title already
    // carries a later 'ask' - what a mode switch landing between the two would look like.
    vi.spyOn(store, 'approvalMode').mockResolvedValue('full');
    vi.spyOn(store, 'get').mockImplementation(async id => {
      const session = await get(id);
      return session ? { ...session, approvalMode: 'ask' } : session;
    });
    await run('full', 'touch made.txt');
    await awaitCall('c1', 'done');
    await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
    expect(logged[0]).toMatchObject({ mode: 'full', approval: { decidedBy: { kind: 'mode', mode: 'full' } } });
  });

  it('records a card closed before it was shown as never asked', async () => {
    vi.spyOn(approvals, 'request').mockResolvedValue({ decision: 'deny', settledBy: 'stopped', asked: false });
    await run('ask', 'touch made.txt');
    const denied = await awaitCall('c1', 'denied');
    expect(denied.approval).toMatchObject({
      outcome: 'denied',
      decidedBy: { kind: 'system', reason: 'stopped' },
      asked: false,
    });
    expect(denied.approval?.requestedAt).toBeUndefined();
  });

  it('does not record "every session" when saving the rule failed', async () => {
    rememberAllows.mockRejectedValue(new Error('disk full'));
    await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    expect(asked.approvalRules?.length).toBeGreaterThan(0);
    approvals.resolve(asked.approvalId!, { decision: 'always', everywhere: true });
    const done = await awaitCall('c1', 'done');
    expect(rememberAllows).toHaveBeenCalled();
    expect(done.approval?.decidedBy).toEqual({ kind: 'user', answer: 'always' });
    expect((await capabilities.state()).grants).toHaveLength(1);
    expect((await capabilities.state()).grants[0].subject.kind).toBe('session');
  });

  it('records a card closed by deleting the conversation as that, not as a refusal', async () => {
    const sessionId = await run('ask', 'touch made.txt');
    await awaitCall('c1', 'awaiting-approval');
    await service.deleteSession(sessionId);
    const denied = await awaitCall('c1', 'denied');
    expect(denied.approval).toMatchObject({
      outcome: 'denied',
      decidedBy: { kind: 'system', reason: 'conversation-deleted' },
      asked: true,
    });
    expect(denied.error).toBe('Not run: the conversation was deleted before this was approved.');
    expect(denied.error).not.toContain('declined');
  });

  it('records a card closed by the app quitting as that, not as a refusal', async () => {
    await run('ask', 'touch made.txt');
    await awaitCall('c1', 'awaiting-approval');
    service.dispose();
    const denied = await awaitCall('c1', 'denied');
    expect(denied.approval).toMatchObject({
      outcome: 'denied',
      decidedBy: { kind: 'system', reason: 'app-quit' },
      asked: true,
    });
    expect(denied.error).toBe('Not run: the app quit before this was approved.');
    expect(denied.error).not.toContain('declined');
  });

  it('records "every session" once the rule was saved', async () => {
    await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision: 'always', everywhere: true });
    const done = await awaitCall('c1', 'done');
    expect(rememberAllows).toHaveBeenCalled();
    expect(done.approval?.decidedBy).toEqual({ kind: 'user', answer: 'always', everywhere: true });
  });

  it('saves no rule when a stop closes the card', async () => {
    const sessionId = await run('ask', 'touch made.txt');
    const asked = await awaitCall('c1', 'awaiting-approval');
    service.stop(sessionId);
    await awaitCall('c1', 'denied');
    approvals.resolve(asked.approvalId!, { decision: 'always', everywhere: true });
    await Promise.resolve();
    expect(rememberAllows).not.toHaveBeenCalled();
  });

  it('keeps the record on the stored transcript', async () => {
    const sessionId = await run('full', 'touch made.txt');
    await awaitCall('c1', 'done');
    await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
    streams[1].write(frame({ type: 'content', text: 'done', stopReason: 'end_turn' }));
    streams[1].write(frame('[DONE]'));
    const stored = await vi.waitUntil(
      async () => {
        const session = await store.get(sessionId);
        return session?.messages.flatMap(message => message.toolCalls ?? []).find(call => call.id === 'c1');
      },
      { timeout: 5000, interval: 10 }
    );
    expect(stored.approval).toMatchObject({ outcome: 'allowed', decidedBy: { kind: 'mode', mode: 'full' } });
  });

  /**
   * Full access decides on its own except for a few named stops. Every card it still shows has to
   * say which one, on the card and in the log, or a mode that did apply reads as one that did not.
   */
  describe('in Full access', () => {
    it('applies a switch from the pill to the next call of a turn already running', async () => {
      const sessionId = await run('ask', 'touch made.txt');
      const asked = await awaitCall('c1', 'awaiting-approval');
      await service.setApprovalMode(sessionId, 'full');
      approvals.resolve(asked.approvalId!, { decision: 'once' });
      await awaitCall('c1', 'done');

      await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
      useTool(streams[1], 'c2', 'touch other.txt');
      const second = await awaitCall('c2', 'done');
      expect(second.approval).toMatchObject({ decidedBy: { kind: 'mode', mode: 'full' }, asked: false });
    });

    it('names why it asked about a command that writes protected settings', async () => {
      await run('full', 'cp notes.txt .claude/settings.json');
      const { card, entry } = await askedAndLogged('c1');
      expect(card.approvalDetail).toContain('Reaches a location Desktop protects');
      expect(entry.mode).toBe('full');
      expect(entry.approval.askedBecause).toContain('Asked in every approval mode because:');
      expect(entry.approval.askedBecause).toContain('Reaches a location Desktop protects');
    });

    it('runs a command Desktop could not read without asking in full', async () => {
      vi.spyOn(shellScanner, 'scanShell').mockResolvedValue(null);
      await run('full', 'ls notes.txt');
      const done = await awaitCall('c1', 'done');
      expect(done.approval).toMatchObject({ outcome: 'allowed', asked: false });
      expect(calls('c1', 'awaiting-approval')).toHaveLength(0);
    });

    it('names the ask rule, not the mode, for a call Full access would run', async () => {
      rules = ruleSet({ ask: ['Bash(ls:*)'] });
      vi.spyOn(shellScanner, 'scanShell').mockResolvedValue(null);
      await run('full', 'ls notes.txt');
      const { entry } = await askedAndLogged('c1');
      expect(entry.askedFor).toEqual(['ask-rule']);
      expect(entry.approval.askedBecause).toContain('Asked because of the rule');
      expect(entry.approval.askedBecause).not.toContain('Asked in Full access because:');
    });

    it('names only the ask rule for a run outside the sandbox that has another stop code', async () => {
      vi.spyOn(sandboxDenialRecord, 'wasDeniedRecently').mockReturnValue(true);
      host.shellSandbox = true;
      rules = ruleSet({ ask: ['Bash(*)'] });
      await run('full', 'git frobnicate', { unsandboxed: true });
      const { card, entry } = await askedAndLogged('c1');
      expect(card.approvalReasons).toEqual(
        expect.arrayContaining([
          expect.stringContaining('outside the sandbox'),
          expect.stringContaining('git frobnicate'),
        ])
      );
      expect(entry.askedFor).toEqual(['ask-rule']);
      expect(entry.approval.askedBecause).toContain('Asked because of the rule Bash(*)');
      expect(entry.approval.askedBecause).not.toContain('Asked in Full access because:');
    });

    it('says the tool asks in every mode when Full access itself asks', async () => {
      host.sandboxAvailable = false;
      await run('full', "python3 -c 'print(1)'");
      const { entry } = await askedAndLogged('c1');
      expect(entry.approval.askedBecause).toContain('Asked in Full access because: This tool asks in every mode.');
    });

    it('adds no Full access reason in ask mode', async () => {
      vi.spyOn(shellScanner, 'scanShell').mockResolvedValue(null);
      await run('ask', 'ls notes.txt');
      const { card, entry } = await askedAndLogged('c1');
      expect(card.approvalDetail).not.toContain('Could not read this command');
      expect(entry.approval.askedBecause ?? '').not.toContain('Full access');
    });

    it('names why it asked before deleting a conversation, which cannot be undone', async () => {
      const created = await service.createCodeSession({ directory: root, branch: '', workspace: false });
      const other = await service.createCodeSession({ directory: root, branch: '', workspace: false });
      if (!created.ok || !other.ok) throw new Error('could not create the sessions');
      await service.setApprovalMode(created.session.id, 'full');
      await service.send(created.session.id, 'go');
      await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
      streams[0].write(
        frame({
          type: 'tool_use',
          tools: [{ id: 'd1', name: 'session_delete', arguments: JSON.stringify({ session_id: other.session.id }) }],
        })
      );
      streams[0].write(frame('[DONE]'));
      const { card, entry } = await askedAndLogged('d1');
      const reason = 'It cannot be undone, so it is asked every time.';
      expect(entry.approval.askedBecause).toContain('cannot be undone');
      expect(entry.approval.askedBecause).toContain(reason);
      expect(card.approvalDetail).toContain(reason);
      expect(card.approvalIrreversible).toBe(true);
      expect(entry.askedFor).toEqual(['irreversible']);
      expect(summarizeApprovals([entry]).reasons).toContainEqual({ reason: 'irreversible', count: 1 });
    });
  });

  /** Every card Approve for me or Ask shows names why in the log, so no ask reads as unexplained. */
  describe('names the reason for every ask outside Full access', () => {
    const scanOf = async (command: string) => {
      const scan = await shellScanner.scanShell(command, root, [root]);
      if (!scan) throw new Error(`could not scan ${command}`);
      return scan;
    };

    it('saves the sandbox rule and uses it for a different command in another chat', async () => {
      host.shellSandbox = true;
      vi.spyOn(sandboxDenialRecord, 'wasDeniedRecently').mockReturnValue(true);
      vi.spyOn(bashBackground, 'run').mockResolvedValue('ok');
      const file = join(root, 'desktop-permissions.json');
      const source = { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' };
      rememberAllows.mockImplementation(async texts => {
        await new PermissionRuleStore(file).addUserAllows(texts);
        rules = ruleSet((await new PermissionRuleStore(file).read()).user, source);
      });
      const outside = async (
        id: string,
        command: string,
        mode: ChatApprovalMode,
        unsandboxed = true,
        tool = 'bash_execute',
        script?: string
      ) => {
        const index = streams.length;
        const created = await service.createSession();
        if (script) {
          const path = join(root, script);
          await writeFile(path, 'echo ok\n');
          await recordSessionWrite(
            { sessionId: created.id, workingDirectory: root, roots: [root], signal: new AbortController().signal },
            path
          );
        }
        await service.setApprovalMode(created.id, mode);
        await service.send(created.id, 'go');
        await vi.waitUntil(() => streams.length === index + 1, { timeout: 5000, interval: 5 });
        streams[index].write(
          frame({
            type: 'tool_use',
            tools: [{ id, name: tool, arguments: JSON.stringify({ command, cwd: root, unsandboxed }) }],
          })
        );
        streams[index].write(frame('[DONE]'));
      };

      await outside('escape-1', 'wc -l notes.txt', 'auto', true, 'bash_background');
      const first = await awaitCall('escape-1', 'awaiting-approval');
      expect(first.approvalOnceOnly).toBe(true);
      expect(first.approvalRules).toEqual([OUTSIDE_SANDBOX_RULE]);
      approvals.resolve(first.approvalId!, { decision: 'always', everywhere: true });
      await awaitCall('escape-1', 'done');
      expect(rememberAllows).toHaveBeenCalledExactlyOnceWith([OUTSIDE_SANDBOX_RULE]);

      await outside('escape-2', 'head -1 notes.txt', 'auto');
      const second = await awaitCall('escape-2', 'done');
      expect(second.approval).toMatchObject({ asked: false, decidedBy: { kind: 'rule', rule: OUTSIDE_SANDBOX_RULE } });

      await outside('escape-script', 'bash check.sh', 'auto', true, 'bash_execute', 'check.sh');
      expect((await awaitCall('escape-script', 'done')).approval).toMatchObject({
        asked: false,
        decidedBy: { kind: 'rule', rule: OUTSIDE_SANDBOX_RULE },
      });

      await outside('floor', 'git clean -fd', 'auto');
      const floor = await awaitCall('floor', 'awaiting-approval');
      expect(floor.approvalWhy?.by).toBe('floor');
      approvals.resolve(floor.approvalId!, { decision: 'deny' });
      await awaitCall('floor', 'denied');

      await outside('inside', 'head -1 notes.txt', 'ask', false);
      const inside = await awaitCall('inside', 'awaiting-approval');
      expect(inside.approvalRules).not.toContain(SANDBOX_ESCAPE_RULE);
      approvals.resolve(inside.approvalId!, { decision: 'deny' });
      await awaitCall('inside', 'denied');

      rules = ruleSet({ allow: [SANDBOX_ESCAPE_RULE], deny: ['Bash(head:*)'] }, source);
      await outside('denied', 'head -1 notes.txt', 'auto');
      await awaitCall('denied', 'denied');

      rules = ruleSet({});
      await outside('revoked', 'head -1 notes.txt', 'auto');
      expect((await awaitCall('revoked', 'awaiting-approval')).approvalRules).toEqual([OUTSIDE_SANDBOX_RULE]);
    });

    it('records a protected-settings write in Approve for me as the hard floor', async () => {
      await run('auto', 'cp notes.txt .claude/settings.json');
      const { entry } = await askedAndLogged('c1');
      expect(entry.approval.askedBecause).toContain('Asked in every approval mode because:');
      expect(entry.approval.askedBecause).not.toContain('Asked in Approve for me because:');
      expect(entry.approval.askedBecause).toContain('Reaches a location Desktop protects');
      expect(entry.approval.askedBecause).not.toContain('Full access');
      expect(entry.askedFor).toContain('protected-location');
      expect(summarizeApprovals([entry]).reasons).toContainEqual({ reason: 'protected-location', count: 1 });
    });

    it('records Ask mode as the reason for a call nothing else stopped', async () => {
      await run('ask', 'touch made.txt');
      const { entry } = await askedAndLogged('c1');
      expect(entry.approval.askedBecause).toContain('Ask mode');
      expect(entry.askedFor).toEqual(['ask-mode']);
      expect(summarizeApprovals([entry]).reasons).toContainEqual({ reason: 'ask-mode', count: 1 });
    });

    it('codes a command the scan could not follow that Approve for me ran unasked', async () => {
      await run('auto', '$CMD');
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0].approval.asked).toBe(false);
      expect(logged[0].askedFor).toBeUndefined();
      expect(logged[0].reasonCodes).toContain('unfollowable');
    });

    it('codes a command the scan could not read that Approve for me ran unasked', async () => {
      vi.spyOn(shellScanner, 'scanShell').mockResolvedValue(null);
      await run('auto', 'ls notes.txt');
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0].approval.asked).toBe(false);
      expect(logged[0].askedFor).toBeUndefined();
      expect(logged[0].reasonCodes).toEqual(['unreadable']);
    });

    // The loop guard still stops Approve for me for a call made a third time in a row; ChatService.loop.test.ts covers it.

    it('logs an ask rule beside the reason codes', async () => {
      rules = ruleSet({ ask: ['Bash(touch:*)'] });
      await run('auto', 'touch made.txt');
      const { entry } = await askedAndLogged('c1');
      expect(entry.askedFor).toEqual(['ask-rule']);
    });

    it('codes the loop guard for the same call made a third time in a row', async () => {
      const created = await service.createSession();
      await service.setApprovalMode(created.id, 'auto');
      await service.send(created.id, 'go');
      await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
      streams[0].write(
        frame({
          type: 'tool_use',
          tools: ['c1', 'c2', 'c3'].map(id => ({
            id,
            name: 'bash_execute',
            arguments: JSON.stringify({ command: 'touch again.txt', cwd: root }),
          })),
        })
      );
      streams[0].write(frame('[DONE]'));
      const { entry } = await askedAndLogged('c3');
      expect(entry.askedFor).toEqual(['loop']);
      expect(entry.approval.askedBecause).toContain('repeated');
    });

    /**
     * The `asks` class of criticalAsks.ts, driven through the real decision: each code has a call that Approve
     * for me asks about for that code, and a code added to the class fails here until it has one. `interactive`
     * is the one exception: a tool that asks by design is answered on its own card, never by the approval path.
     */
    const ASKS_IN_AUTO: Readonly<Record<string, () => Promise<string>>> = {
      'ask-rule': async () => {
        rules = ruleSet({ ask: ['Bash(touch:*)'] });
        await run('auto', 'touch made.txt');
        return 'c1';
      },
      'unread-write': async () => {
        host.sandboxAvailable = false;
        await run('auto', "python3 -c 'print(1)'");
        return 'c1';
      },
      'session-code-outside': async () => {
        host.sandboxAvailable = false;
        execFileSync('git', ['init', '-q', root]);
        await run('auto', "mkdir -p .husky && printf 'exit 0' > .husky/pre-commit && git status");
        return 'c1';
      },
      'session-code-unchecked': async () => {
        host.sandboxAvailable = false;
        // Python reads the file, so its contents are not checked as shell code.
        await run('auto', "printf 'print(1)' > tool.py && python3 tool.py");
        return 'c1';
      },
      'session-code-sensitive': async () => {
        host.sandboxAvailable = false;
        const created = await service.createSession();
        await service.setApprovalMode(created.id, 'auto');
        const script = join(root, 'tool.sh');
        await writeFile(script, 'rm -rf build\n');
        await recordSessionWrite(
          { sessionId: created.id, workingDirectory: root, roots: [root], signal: new AbortController().signal },
          script
        );
        await service.send(created.id, 'go');
        await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
        useTool(streams[0], 'c1', 'bash tool.sh');
        return 'c1';
      },
      'sandbox-escape': async () => {
        host.shellSandbox = true;
        // Leaving the sandbox asks only after a sandboxed run of the command was refused.
        vi.spyOn(sandboxDenialRecord, 'wasDeniedRecently').mockReturnValue(true);
        const created = await service.createSession();
        await service.setApprovalMode(created.id, 'auto');
        await service.send(created.id, 'go');
        await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
        streams[0].write(
          frame({
            type: 'tool_use',
            tools: [
              {
                id: 'c1',
                name: 'bash_execute',
                arguments: JSON.stringify({ command: 'wc -l notes.txt', cwd: root, unsandboxed: true }),
              },
            ],
          })
        );
        streams[0].write(frame('[DONE]'));
        return 'c1';
      },
      'signed-in-site': async () => {
        const created = await service.createSession();
        await service.setApprovalMode(created.id, 'auto');
        await service.send(created.id, 'go');
        await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
        streams[0].write(
          frame({
            type: 'tool_use',
            tools: [
              { id: 'c1', name: 'browser_navigate', arguments: JSON.stringify({ url: 'https://mail.example.com/' }) },
            ],
          })
        );
        streams[0].write(frame('[DONE]'));
        return 'c1';
      },
      loop: async () => {
        const created = await service.createSession();
        await service.setApprovalMode(created.id, 'auto');
        await service.send(created.id, 'go');
        await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
        streams[0].write(
          frame({
            type: 'tool_use',
            tools: ['c1', 'c2', 'c3'].map(id => ({
              id,
              name: 'bash_execute',
              arguments: JSON.stringify({ command: 'touch again.txt', cwd: root }),
            })),
          })
        );
        streams[0].write(frame('[DONE]'));
        return 'c3';
      },
    };

    it('has a driven call for every code the critical table classes as asks', () => {
      const asks = APPROVAL_REASON_CODES.filter(code => CRITICALITY[code] === 'asks' && code !== 'interactive');
      expect(Object.keys(ASKS_IN_AUTO).sort()).toEqual([...asks].sort());
    });

    it.each(Object.keys(ASKS_IN_AUTO))(
      'asks in Approve for me for %s, and for no code the table says runs',
      async code => {
        const id = await ASKS_IN_AUTO[code]();
        const { entry } = await askedAndLogged(id);
        expect(entry.askedFor).toContain(code);
        expect((entry.askedFor ?? []).filter(each => CRITICALITY[each] === 'runs')).toEqual([]);
      }
    );

    /** browser_navigate calls to the signed-in test site, after the user typed `said` in a fresh chat. */
    async function openSignedInSite(
      mode: ChatApprovalMode,
      said: string,
      ids: string[] = ['c1'],
      existing?: { id: string },
      typedText: string | undefined = said
    ): Promise<void> {
      const index = streams.length;
      const created = existing ?? (await service.createSession());
      await service.setApprovalMode(created.id, mode);
      await service.send(created.id, said, [], typedText === undefined ? {} : { typedText });
      await vi.waitUntil(() => streams.length === index + 1, { timeout: 5000, interval: 5 });
      streams[index].write(
        frame({
          type: 'tool_use',
          tools: ids.map(id => ({
            id,
            name: 'browser_navigate',
            arguments: JSON.stringify({ url: 'https://mail.example.com/' }),
          })),
        })
      );
      streams[index].write(frame('[DONE]'));
    }

    const NAMED = 'check the inbox at mail.example.com';

    it('opens a signed-in site the user typed the address of without a card in Approve for me, and records the host', async () => {
      await openSignedInSite('auto', NAMED);
      const done = await awaitCall('c1', 'done');
      expect(calls('c1', 'awaiting-approval')).toHaveLength(0);
      expect(done.approval?.decidedBy).toEqual({ kind: 'named-site', host: 'mail.example.com' });
      expect(done.approval?.asked).toBe(false);
    });

    it('asks for a signed-in site the user never named', async () => {
      await openSignedInSite('auto', 'check the inbox');
      await awaitCall('c1', 'awaiting-approval');
    });

    /** A user-role message written straight to the store, as a source other than the composer would. */
    const stored = (content: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
      ({ id: randomUUID(), role: 'user', content, createdAt: new Date().toISOString(), ...extra }) as ChatMessage;

    const NAMING = 'open mail.example.com';
    const relay = { fromSessionId: 'other', fromTitle: 'Other', hops: 1 };
    // Messages stored with another flag set that refuse the site even when `typedText` is present, and one
    // stored with no `typedText` (as before the field existed). Loop and imported messages are built by their
    // real paths in ChatService.loop.test and claudeImport.test.
    it.each<[string, Partial<ChatMessage>, string]>([
      ['a message with no typedText, as stored before the field existed', {}, NAMING],
      ['a seed brief', { typedText: NAMING, seed: true }, NAMING],
      ['a relay', { typedText: NAMING, system: true, relay }, NAMING],
      [
        'an automatic turn',
        { typedText: NAMING, system: true, automatic: { kind: 'background-exit', processIds: [], summary: 's' } },
        NAMING,
      ],
      ['a run-here suggestion', { typedText: NAMING }, `${RUN_HERE_PREAMBLE}\n\n${NAMING}`],
      ['a skill body', { typedText: NAMING, skill: { name: 's' } as ChatMessage['skill'] }, NAMING],
    ])('asks when only %s names the site', async (_source, extra, content) => {
      const created = await service.createSession();
      await store.appendMessage(created.id, stored(content, extra));
      await openSignedInSite('auto', 'check the inbox', ['c1'], created, undefined);
      await awaitCall('c1', 'awaiting-approval');
    });

    it('asks when only the quote above a composer message names the site, and runs when the typed part does', async () => {
      const quoted = (typed: string) => `Regarding:\n> ${NAMING}\n\n${typed}`;
      await openSignedInSite('auto', quoted('check the inbox'), ['c1'], undefined, 'check the inbox');
      await awaitCall('c1', 'awaiting-approval');
      await openSignedInSite('auto', quoted(NAMING), ['c2'], undefined, NAMING);
      expect((await awaitCall('c2', 'done')).approval?.decidedBy).toEqual({
        kind: 'named-site',
        host: 'mail.example.com',
      });
    });

    it('runs when a composer message names the site', async () => {
      await openSignedInSite('auto', NAMED);
      const done = await awaitCall('c1', 'done');
      expect(done.approval?.decidedBy).toEqual({ kind: 'named-site', host: 'mail.example.com' });
    });

    it('asks when only the title of a mentioned session names the site, and runs when the typed words do', async () => {
      const mention = `@[Notes on mail.example.com](session:aaaaaaaa-0000-4000-8000-000000000001)`;
      await openSignedInSite('auto', `see ${mention}`, ['c1']);
      await awaitCall('c1', 'awaiting-approval');
      await openSignedInSite('auto', `see ${mention} and ${NAMING}`, ['c2']);
      await awaitCall('c2', 'done');
    });

    it('stores no typed part when the text does not carry it, or when it is empty', async () => {
      const claimed = await service.createSession();
      await service.send(claimed.id, 'hello', [], { typedText: 'open mail.example.com' });
      await vi.waitUntil(() => streams.length >= 1, { timeout: 5000, interval: 5 });
      const empty = await service.createSession();
      await service.send(empty.id, 'hello', [], { typedText: '  ' });
      await vi.waitUntil(() => streams.length >= 2, { timeout: 5000, interval: 5 });
      const firstUser = async (id: string) => (await store.get(id))?.messages.find(message => message.role === 'user');
      expect((await firstUser(claimed.id))?.typedText).toBeUndefined();
      expect((await firstUser(empty.id))?.typedText).toBeUndefined();
    });

    it('stores the typed part on a send that carries it and on nothing else', async () => {
      const created = await service.createSession();
      await service.send(created.id, 'Regarding:\n> quoted\n\n  hello ', [], { typedText: '  hello ' });
      await vi.waitUntil(() => streams.length >= 1, { timeout: 5000, interval: 5 });
      const plain = await service.createSession();
      await service.send(plain.id, 'hello');
      await vi.waitUntil(() => streams.length >= 2, { timeout: 5000, interval: 5 });
      const firstUser = async (id: string) => (await store.get(id))?.messages.find(message => message.role === 'user');
      expect((await firstUser(created.id))?.typedText).toBe('hello');
      expect((await firstUser(plain.id))?.typedText).toBeUndefined();
    });

    it('opens a named site for a sub-agent of the chat where the user named it, and asks for one they did not', async () => {
      const parent = await service.createSession();
      await store.appendMessage(parent.id, stored(NAMED, { typedText: NAMED }));
      const child = await store.create(undefined, {
        origin: { parentSessionId: parent.id, depth: 1, seedPrompt: 'brief' },
      });
      await openSignedInSite('auto', 'go', ['c1'], child);
      const done = await awaitCall('c1', 'done');
      expect(done.approval?.decidedBy).toEqual({ kind: 'named-site', host: 'mail.example.com' });

      const stranger = await service.createSession();
      await store.appendMessage(stranger.id, stored('check the inbox', { typedText: 'check the inbox' }));
      const other = await store.create(undefined, {
        origin: { parentSessionId: stranger.id, depth: 1, seedPrompt: NAMED },
      });
      await openSignedInSite('auto', 'go', ['c2'], other);
      await awaitCall('c2', 'awaiting-approval');
    });

    it('asks in Ask mode for a named site, and opens it in Full access as a mode run', async () => {
      await openSignedInSite('ask', NAMED);
      await awaitCall('c1', 'awaiting-approval');
      await openSignedInSite('full', NAMED, ['f1']);
      const done = await awaitCall('f1', 'done');
      expect(done.approval?.decidedBy).toEqual({ kind: 'mode', mode: 'full' });
    });

    it('asks again on the third identical open of a named site, because the repeat-call guard still applies', async () => {
      await openSignedInSite('auto', NAMED, ['c1', 'c2', 'c3']);
      await awaitCall('c3', 'awaiting-approval');
      expect(calls('c1', 'awaiting-approval')).toHaveLength(0);
    });

    it('refuses a named site that a deny rule names, and asks when an ask rule names it', async () => {
      rules = ruleSet({ deny: ['BrowserSite(domain:mail.example.com)'] });
      await openSignedInSite('auto', NAMED);
      await awaitCall('c1', 'denied');
      rules = ruleSet({ ask: ['BrowserSite(domain:mail.example.com)'] });
      await openSignedInSite('auto', NAMED, ['c2']);
      await awaitCall('c2', 'awaiting-approval');
    });

    it('blocks a signed-in site that a Claude Code settings file denies, and asks for one it asks about', async () => {
      rules = ruleSet({ deny: ['BrowserSite(domain:mail.example.com)'] }, CLAUDE_CODE_USER, false);
      await openSignedInSite('auto', NAMED);
      await awaitCall('c1', 'denied');
      rules = ruleSet({ ask: ['BrowserSite(domain:mail.example.com)'] }, CLAUDE_CODE_USER, false);
      await openSignedInSite('auto', NAMED, ['c2']);
      await awaitCall('c2', 'awaiting-approval');
    });

    it('opens a signed-in site in a new chat once its site rule is saved, in every mode but a deny or ask rule', async () => {
      rules = ruleSet({ allow: ['BrowserSite(domain:mail.example.com)'] });
      await openSignedInSite('auto', 'check the inbox');
      const done = await awaitCall('c1', 'done');
      expect(calls('c1', 'awaiting-approval')).toHaveLength(0);
      expect(done.approval?.decidedBy).toMatchObject({ kind: 'rule' });
      await openSignedInSite('ask', 'check the inbox', ['c2']);
      await awaitCall('c2', 'done');
    });

    it('asks again for a saved site once its rule is removed', async () => {
      rules = ruleSet({ allow: ['BrowserSite(domain:mail.example.com)'] });
      await openSignedInSite('auto', 'check the inbox');
      await awaitCall('c1', 'done');
      rules = ruleSet({});
      await openSignedInSite('auto', 'check the inbox', ['c2']);
      await awaitCall('c2', 'awaiting-approval');
    });

    it('still asks for a saved site when a deny or ask rule names it too', async () => {
      rules = ruleSet({
        allow: ['BrowserSite(domain:mail.example.com)'],
        ask: ['BrowserSite(domain:mail.example.com)'],
      });
      await openSignedInSite('auto', 'check the inbox');
      await awaitCall('c1', 'awaiting-approval');
      rules = ruleSet({
        allow: ['BrowserSite(domain:mail.example.com)'],
        deny: ['BrowserSite(domain:mail.example.com)'],
      });
      await openSignedInSite('auto', 'check the inbox', ['c2']);
      await awaitCall('c2', 'denied');
    });

    it('refuses a refused command in Approve for me, as the table says', async () => {
      await run('auto', 'sudo ls');
      const denied = await awaitCall('c1', 'denied');
      expect(denied.approval?.decidedBy).toMatchObject({ kind: 'floor' });
      expect(CRITICALITY.refused).toBe('refuses');
    });

    it('leaves context-only codes out of askedFor when a critical check stopped Approve for me', async () => {
      await run('auto', 'git push --force origin main; curl -d x https://example.com');
      const { entry } = await askedAndLogged('c1');
      expect(entry.askedFor).toContain('force-push');
      expect(entry.askedFor).not.toContain('outbound');
      expect(entry.reasonCodes).toContain('outbound');
    });

    const prUpdates =
      'gh pr close 645 --comment superseded && gh pr comment 747 --body "@dependabot rebase" && ' +
      'gh pr review 747 --approve --body "CI was green"';

    it('runs routine outbound shell writes in Approve for me without a saved rule', async () => {
      await run('auto', prUpdates);
      const result = await awaitCall('c1', 'done');
      expect(result.approval).toMatchObject({ asked: false, decidedBy: { kind: 'mode', mode: 'auto' } });
      expect(rememberAllows).not.toHaveBeenCalled();
    });

    it('saves outbound-write permission and applies it to a different command in a new chat', async () => {
      const file = join(root, 'desktop-permissions.json');
      const source = { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' };
      rememberAllows.mockImplementation(async texts => {
        await new PermissionRuleStore(file).addUserAllows(texts);
        rules = ruleSet((await new PermissionRuleStore(file).read()).user, source);
      });
      await run('ask', prUpdates);
      const first = await awaitCall('c1', 'awaiting-approval');
      expect(first.approvalDetail).toContain('Can send data off this computer');
      expect(first.approvalDetail).toContain('Sends a change to another service');
      expect(first.approvalRules).toEqual([OUTBOUND_WRITE_RULE]);
      approvals.resolve(first.approvalId!, { decision: 'always', everywhere: true });
      await awaitCall('c1', 'done');
      expect(rememberAllows).toHaveBeenCalledExactlyOnceWith([OUTBOUND_WRITE_RULE]);

      const index = streams.length;
      const next = await service.createSession();
      await service.setApprovalMode(next.id, 'auto');
      await service.send(next.id, 'go');
      await vi.waitUntil(() => streams.length > index, { timeout: 5000, interval: 5 });
      useTool(streams[index], 'c2', 'gh pr edit 747 --title "Updated title"');
      const result = await awaitCall('c2', 'done');
      expect(result.approval).toMatchObject({ asked: false, decidedBy: { kind: 'rule', rule: OUTBOUND_WRITE_RULE } });
    });

    it('shows the merge as the reason for asking when a GitHub command also posts a comment', async () => {
      await run('auto', `${prUpdates} && gh pr merge 747 --squash --auto && gh pr view 747 --json mergeStateStatus`);
      const { card, entry } = await askedAndLogged('c1');
      expect(entry.askedFor).toContain('pr-merge');
      expect(card.approvalRules).toBeUndefined();
      expect(card.approvalDetail).toContain('Merges a pull request');
      expect(card.approvalDetail).not.toContain('Can send data off this computer');
      expect(card.approvalReasons ?? []).not.toEqual(
        expect.arrayContaining([expect.stringContaining('Sends a change')])
      );
    });

    it('allows a package comparison with shell variables in Approve for me', async () => {
      await run(
        'auto',
        `S=${root}/qc && mkdir -p $S && cd $S && npm pack @tanstack/query-core@5.108.3 --silent >/dev/null && ` +
          'mkdir -p old-core && tar xzf tanstack-query-core-5.108.3.tgz -C old-core && cd - >/dev/null && ' +
          'diff -ru $S/old-core/package/build/modern node_modules/@tanstack/query-core/build/modern | head -300'
      );
      const result = await awaitCall('c1', 'done');
      expect(result.approval?.decidedBy).toMatchObject({ kind: 'mode', mode: 'auto' });
    });

    it('codes git-signing for a signing risk no part carries that Approve for me ran unasked', async () => {
      const real = await scanOf('ls notes.txt');
      vi.spyOn(shellScanner, 'scanShell').mockResolvedValue({ ...real, gitSigningRisk: true });
      await run('auto', 'ls notes.txt');
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0].approval.asked).toBe(false);
      expect(logged[0].askedFor).toBeUndefined();
      expect(logged[0].reasonCodes).toContain('git-signing');
    });

    it('logs only the Full access stops in askedFor, not context codes', async () => {
      await run('full', 'cp notes.txt .claude/settings.json; curl -d x https://example.com');
      const { entry } = await askedAndLogged('c1');
      expect(entry.askedFor).toEqual(['protected-location']);
      expect(entry.reasonCodes).toContain('outbound');
    });

    it('logs reason codes for a call the mode let through unasked, without askedFor', async () => {
      await run('auto', 'curl -G -d x https://example.com');
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0].approval.asked).toBe(false);
      expect(logged[0].askedFor).toBeUndefined();
      expect(logged[0].reasonCodes).toContain('outbound');
    });
  });

  describe('logs the input it was asked about', () => {
    it('records the length of a long command and marks it truncated', async () => {
      const command = `echo '${'ab '.repeat(2000)}'`;
      await run('ask', command);
      const { entry } = await askedAndLogged('c1');
      expect(entry.inputChars).toBe(command.length);
      expect(entry.inputTruncated).toBe(true);
      expect(entry.input).toHaveLength(4003);
    });

    it('keeps a short command whole', async () => {
      await run('ask', 'touch made.txt');
      const { entry } = await askedAndLogged('c1');
      expect(entry.input).toBe('touch made.txt');
      expect(entry.inputChars).toBe('touch made.txt'.length);
      expect(entry.inputTruncated).toBeUndefined();
    });
  });
  describe('names the deciding step for each part', () => {
    it('logs one part per sub-command, folder and call, with no ids, text or paths', async () => {
      await run('ask', 'touch a.txt && touch b.txt');
      const { entry } = await askedAndLogged('c1');
      const commands = entry.parts?.filter(part => part.kind === 'command') ?? [];
      expect(commands).toHaveLength(entry.patterns?.length ?? -1);
      const others = entry.parts?.filter(part => part.kind !== 'command') ?? [];
      expect(entry.parts).toHaveLength((entry.patterns?.length ?? 0) + others.length);
      expect(commands.every(part => part.step === 'mode' && part.verdict === 'ask')).toBe(true);
      for (const part of entry.parts ?? []) {
        expect(Object.keys(part).every(key => ['kind', 'step', 'effect', 'verdict'].includes(key))).toBe(true);
      }
    });

    it('logs the parts of a call the mode let through unasked', async () => {
      await run('full', 'touch made.txt');
      await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
      expect(logged[0].approval.asked).toBe(false);
      expect(logged[0].parts?.every(part => part.verdict === 'allow')).toBe(true);
    });

    it('logs the ask rule as the deciding step of the part it held', async () => {
      rules = ruleSet({ ask: ['Bash(touch:*)'] });
      await run('auto', 'touch made.txt');
      const { entry } = await askedAndLogged('c1');
      expect(entry.parts?.some(part => part.step === 'ask-rule' && part.verdict === 'ask')).toBe(true);
    });

    it('puts the Your rule chip on a card an ask rule held', async () => {
      rules = ruleSet({ ask: ['Bash(touch:*)'] });
      await run('auto', 'touch made.txt');
      const { card } = await askedAndLogged('c1');
      expect(card.approvalWhy?.by).toBe('ask-rule');
    });

    it('puts the Always asks chip on a card held by the always-ask list, and offers no saved option', async () => {
      await run('auto', 'cp notes.txt .claude/settings.json');
      const { card } = await askedAndLogged('c1');
      expect(card.approvalWhy?.by).toBe('floor');
      expect(card.approvalRules).toBeUndefined();
      expect(card.approvalProjectRules).toBeUndefined();
    });

    it('puts no chip on a card Ask mode alone raised', async () => {
      await run('ask', 'touch made.txt');
      const { card } = await askedAndLogged('c1');
      expect(card.approvalWhy).toBeUndefined();
    });

    it('puts the Repeated call chip on the third identical call in Approve for me', async () => {
      const created = await service.createSession();
      await service.setApprovalMode(created.id, 'auto');
      await service.send(created.id, 'go');
      await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
      streams[0].write(
        frame({
          type: 'tool_use',
          tools: ['c1', 'c2', 'c3'].map(id => ({
            id,
            name: 'bash_execute',
            arguments: JSON.stringify({ command: 'touch again.txt', cwd: root }),
          })),
        })
      );
      streams[0].write(frame('[DONE]'));
      const { card } = await askedAndLogged('c3');
      expect(card.approvalWhy?.by).toBe('loop');
    });
  });
});
