import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatApprovalMode, ChatStreamEvent, ChatToolCall } from '@shared/chat';
import type { PermissionList } from '@shared/permissions';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ChatService } from './ChatService';
import { SessionStore } from './SessionStore';
import type { ApprovalLogEntry } from './permissions/ApprovalLog';
import { PermissionRuleSet, compileRule, parseRule, type CompiledRule, type RuleSource } from './permissions/rules';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';
import { bashExecute } from './tools/shellTools';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

const CLAUDE_CODE_USER: RuleSource = { id: 'cc-user', label: 'Claude Code user', path: '/x/settings.json' };

function ruleSet(
  lists: Partial<Record<PermissionList, string[]>>,
  source: RuleSource = CLAUDE_CODE_USER
): PermissionRuleSet {
  const compiled: CompiledRule[] = [];
  for (const [list, texts] of Object.entries(lists) as [PermissionList, string[]][]) {
    for (const text of texts) {
      const parsed = parseRule(text, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, list, source, { home: '/nowhere', root: null, cwd: null });
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled);
}

/**
 * The hard floor at the gate (permissions/hardFloor.ts): it holds in every mode, Full access
 * included, ahead of saved allow rules, and leaves everyday calls to the mode.
 */
describe('ChatService hard floor', () => {
  let service: ChatService;
  let store: SessionStore;
  let approvals: ApprovalGate;
  let events: ChatStreamEvent[];
  let streams: PassThrough[];
  let root: string;
  let rules: PermissionRuleSet;
  let logged: ApprovalLogEntry[];
  let rememberAllows: Mock<(rules: readonly string[]) => Promise<void>>;

  const calls = (id: string, status: ChatToolCall['status']): ChatToolCall[] =>
    events
      .map(event => (event.type === 'tool-start' || event.type === 'tool-end' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.id === id && call.status === status);

  const awaitCall = (id: string, status: ChatToolCall['status']) =>
    vi.waitUntil(() => calls(id, status)[0], { timeout: 5000, interval: 10 });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-floor-')));
    await writeFile(join(root, 'notes.txt'), 'hello\n', 'utf8');
    approvals = new ApprovalGate();
    rules = ruleSet({});
    logged = [];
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
    store = new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-floor-sessions-')), 'test-model');
    service = new ChatService({
      store,
      access: { list: async () => [root] } as unknown as AccessStore,
      approvals,
      permissions: {
        rulesFor: async () => rules,
        rememberAllows: rules => testRememberAllows(rules),
        invalidate: vi.fn(),
      },
      approvalLog: {
        append: async entry => {
          testLogged.push(entry);
        },
      },
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => testEvents.push(event),
    });
  });

  afterEach(() => {
    service.dispose();
    for (const stream of streams) stream.end();
    vi.restoreAllMocks();
  });

  function useTool(stream: PassThrough, id: string, command: string): void {
    stream.write(
      frame({
        type: 'tool_use',
        tools: [{ id, name: 'bash_execute', arguments: JSON.stringify({ command, cwd: root }) }],
      })
    );
    stream.write(frame('[DONE]'));
  }

  async function run(mode: ChatApprovalMode, command: string): Promise<string> {
    const created = await service.createSession();
    await service.setApprovalMode(created.id, mode);
    await service.send(created.id, 'go');
    await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
    useTool(streams[0], 'c1', command);
    return created.id;
  }

  const MODES: ChatApprovalMode[] = ['ask', 'auto', 'full'];

  it.each(MODES)('asks before a publish in %s mode and logs the floor as the reason', async mode => {
    await run(mode, 'npm publish');
    const asked = await awaitCall('c1', 'awaiting-approval');
    expect(bashExecute.run).not.toHaveBeenCalled();
    approvals.resolve(asked.approvalId!, { decision: 'once' });
    const done = await awaitCall('c1', 'done');
    expect(done.approval).toMatchObject({
      outcome: 'allowed',
      decidedBy: { kind: 'user', answer: 'once' },
      asked: true,
    });
    expect(done.approval?.askedBecause).toContain('Asked in every approval mode because:');
    await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
    expect(logged[0].askedFor).toContain('publish');
  });

  it.each(['auto', 'full'] as const)('asks before a force push to main in %s mode', async mode => {
    await run(mode, 'git push --force origin main');
    await awaitCall('c1', 'awaiting-approval');
    expect(bashExecute.run).not.toHaveBeenCalled();
  });

  it('is not covered by a saved allow rule, even in Full access', async () => {
    rules = ruleSet({ allow: ['Bash(npm:*)', 'Bash(rm:*)'] });
    await run('full', 'npm publish');
    const asked = await awaitCall('c1', 'awaiting-approval');
    // No rule is offered to save: none could ever cover this call.
    expect(asked.approvalRules).toBeUndefined();
  });

  it('refuses a command on the refuse list in Full access and records the floor as the decider', async () => {
    const sessionId = await run('full', 'sudo ls');
    const denied = await awaitCall('c1', 'denied');
    expect(bashExecute.run).not.toHaveBeenCalled();
    expect(denied.error).toBe(
      'Refused: This command runs with elevated privileges. It was not run. Do not try to run it again or work around it.'
    );
    expect(denied.approval).toMatchObject({
      outcome: 'denied',
      decidedBy: { kind: 'floor', reason: 'This command runs with elevated privileges.' },
      asked: false,
    });
    await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
    expect(logged[0]).toMatchObject({
      sessionId,
      mode: 'full',
      reasonCodes: ['refused'],
      approval: { decidedBy: { kind: 'floor' } },
    });
  });

  it('refuses ahead of an allow rule', async () => {
    rules = ruleSet({ allow: ['Bash(sudo:*)'] });
    await run('ask', 'sudo ls');
    const denied = await awaitCall('c1', 'denied');
    expect(denied.approval?.decidedBy).toMatchObject({ kind: 'floor' });
  });

  it('keeps a floor card waiting when a rule that would cover it is saved meanwhile', async () => {
    await run('full', 'npm publish');
    await awaitCall('c1', 'awaiting-approval');
    rules = ruleSet({ allow: ['Bash(npm:*)'] });
    await approvals.settleCovered();
    expect(calls('c1', 'done')).toHaveLength(0);
    expect(bashExecute.run).not.toHaveBeenCalled();
  });

  it.each(['ask', 'auto', 'full'] as const)(
    'sends a protected file change its own scope, so the card can say what "Allow in this chat" covers (%s)',
    async mode => {
      const created = await service.createSession();
      await service.setApprovalMode(created.id, mode);
      await service.send(created.id, 'go');
      await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
      const target = join(root, '.claude', 'skills', 's', 'SKILL.md');
      streams[0].write(
        frame({
          type: 'tool_use',
          tools: [
            {
              id: 'c1',
              name: 'file_edit',
              arguments: JSON.stringify({ path: target, oldText: '', newText: 'x\n' }),
            },
          ],
        })
      );
      streams[0].write(frame('[DONE]'));
      const asked = await awaitCall('c1', 'awaiting-approval');
      expect(asked.approvalWhy?.by).toBe('floor');
      expect(asked.approvalAlways).toBe(`changes to ${target}`);
    }
  );

  it('offers no command pattern on a floor card, and its allowance covers only that exact call', async () => {
    const sessionId = await run('full', 'npm publish');
    const first = await awaitCall('c1', 'awaiting-approval');
    expect(first.approvalAlways ?? '').not.toContain('npm publish');
    approvals.resolve(first.approvalId!, { decision: 'always' });
    await awaitCall('c1', 'done');

    await service.send(sessionId, 'again');
    await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
    useTool(streams[1], 'c2', 'npm publish --tag next');
    await awaitCall('c2', 'awaiting-approval');
    expect(bashExecute.run).toHaveBeenCalledTimes(1);
  });

  it.each(['auto', 'full'] as const)('leaves an everyday command to the mode in %s mode', async mode => {
    await run(mode, 'touch made.txt');
    const done = await awaitCall('c1', 'done');
    expect(done.approval).toMatchObject({ outcome: 'allowed', decidedBy: { kind: 'mode', mode }, asked: false });
  });

  // A command Desktop cannot check is not a floor item: Full access runs it, and a rule can cover it too.
  it('runs a git form Desktop does not list in Full access without asking', async () => {
    await run('full', 'git frobnicate');
    const done = await awaitCall('c1', 'done');
    expect(done.approval).toMatchObject({
      outcome: 'allowed',
      decidedBy: { kind: 'mode', mode: 'full' },
      asked: false,
    });
  });

  it('lets an allow rule cover that command, which the floor does not hold', async () => {
    rules = ruleSet({ allow: ['Bash(git frobnicate)'] });
    await run('full', 'git frobnicate');
    const done = await awaitCall('c1', 'done');
    expect(done.approval).toMatchObject({ outcome: 'allowed', decidedBy: { kind: 'rule' }, asked: false });
  });
});
