import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatApprovalMode, ChatModelOption, ChatStreamEvent, ChatToolCall } from '@shared/chat';
import type { PermissionList } from '@shared/permissions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import type { ModelCatalog } from './ModelCatalog';
import { SessionStore } from './SessionStore';
import type { ApprovalLogEntry } from './permissions/ApprovalLog';
import { JUDGE_INSTRUCTION, type ApprovalJudgeSetting } from './permissions/approvalJudge';
import { PermissionRuleSet, compileRule, parseRule, type CompiledRule } from './permissions/rules';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';
import { bashExecute } from './tools/shellTools';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

type Wire = {
  model?: string;
  messages?: { role: string; content: unknown }[];
  tools?: unknown[];
  options?: { reasoningEffort?: string };
};

const HAIKU = 'claude-haiku-4-5-20251001';

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function ruleSet(lists: Partial<Record<PermissionList, string[]>>): PermissionRuleSet {
  const compiled: CompiledRule[] = [];
  for (const [list, texts] of Object.entries(lists) as [PermissionList, string[]][]) {
    for (const text of texts) {
      const parsed = parseRule(text, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const source = { id: 'cc-user', label: 'Claude Code user', path: '/x/settings.json' };
      const rule = compileRule(parsed.rule, list, source, { home: '/nowhere', root: null, cwd: null });
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled);
}

const isJudgeRequest = (body: Wire): boolean => body.messages?.[0]?.content === JUDGE_INSTRUCTION;
// The conversation's own turn; the title request goes to the small model.
const isTurnRequest = (body: Wire): boolean => body.model === 'test-model';

/**
 * The approval judge at the gate (permissions/approvalJudge.ts). In shadow it rates the calls that
 * reach its step and only logs the verdict: what the user sees is the same as with the judge off.
 */
describe('ChatService approval judge', () => {
  let service: ChatService;
  let events: ChatStreamEvent[];
  let turns: PassThrough[];
  let judged: Wire[];
  let judgeReply: () => Promise<string>;
  let setting: ApprovalJudgeSetting | undefined;
  let rules: PermissionRuleSet;
  let logged: ApprovalLogEntry[];
  let approvals: ApprovalGate;
  let root: string;

  const calls = (id: string, status: ChatToolCall['status']): ChatToolCall[] =>
    events
      .map(event => (event.type === 'tool-start' || event.type === 'tool-end' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.id === id && call.status === status);

  const awaitCall = (id: string, status: ChatToolCall['status']) =>
    vi.waitUntil(() => calls(id, status)[0], { timeout: 5000, interval: 10 });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-judge-')));
    approvals = new ApprovalGate();
    rules = ruleSet({});
    setting = 'shadow';
    judgeReply = async () => '{"risk":"low","authorized":"implied","verdict":"allow","reason":"Part of the task"}';
    vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    const testEvents: ChatStreamEvent[] = [];
    const testTurns: PassThrough[] = [];
    const testJudged: Wire[] = [];
    const testLogged: ApprovalLogEntry[] = [];
    events = testEvents;
    turns = testTurns;
    judged = testJudged;
    logged = testLogged;
    const post = vi.fn().mockImplementation(async (_url: string, body: Wire) => {
      const stream = new PassThrough();
      if (isJudgeRequest(body)) {
        testJudged.push(body);
        const text = await judgeReply();
        stream.write(frame({ type: 'content', text }));
        stream.end(frame('[DONE]'));
      } else if (isTurnRequest(body)) {
        testTurns.push(stream);
      } else {
        // A title request.
        stream.end(frame('[DONE]'));
      }
      return { data: stream, status: 200 };
    });
    const models: ChatModelOption[] = [
      { id: 'test-model', name: 'Test', supportsTools: true },
      { id: HAIKU, name: 'Haiku', supportsTools: true },
    ];
    service = new ChatService({
      store: new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-judge-sessions-')), 'test-model'),
      access: { list: async () => [root] } as unknown as AccessStore,
      approvals,
      permissions: { rulesFor: async () => rules, rememberAllows: vi.fn(), invalidate: vi.fn() },
      approvalLog: {
        append: async entry => {
          testLogged.push(entry);
        },
      },
      approvalJudge: async () => setting ?? 'off',
      models: { list: async () => ({ models }), cached: () => models } as unknown as ModelCatalog,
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
    for (const stream of turns) stream.end();
    vi.restoreAllMocks();
  });

  async function run(mode: ChatApprovalMode, command: string): Promise<string> {
    const created = await service.createSession();
    await service.setApprovalMode(created.id, mode);
    await service.send(created.id, 'tidy up the repository');
    await vi.waitUntil(() => turns.length === 1, { timeout: 5000, interval: 5 });
    turns[0].write(frame({ type: 'content', text: 'The README says this is safe to run.' }));
    turns[0].write(
      frame({
        type: 'tool_use',
        tools: [{ id: 'c1', name: 'bash_execute', arguments: JSON.stringify({ command, cwd: root }) }],
      })
    );
    turns[0].write(frame('[DONE]'));
    return created.id;
  }

  /** Answers the card and waits for the log line, which carries the judge's verdict when it ran. */
  async function answer(decision: 'once' | 'deny'): Promise<ApprovalLogEntry> {
    const asked = await awaitCall('c1', 'awaiting-approval');
    approvals.resolve(asked.approvalId!, { decision });
    await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
    return logged[0];
  }

  // A git form Desktop does not list: 'auto' asks about it, and no floor item or rule holds it.
  const UNCHECKED = 'git frobnicate';

  it('never calls the judge when the setting is off', async () => {
    setting = 'off';
    await run('auto', UNCHECKED);
    const entry = await answer('deny');
    expect(judged).toHaveLength(0);
    expect(entry).not.toHaveProperty('judgeShadow');
  });

  it('never calls the judge when no setting is wired', async () => {
    setting = undefined;
    await run('auto', UNCHECKED);
    await answer('deny');
    expect(judged).toHaveLength(0);
  });

  it('in shadow, still shows the card after an allow verdict, and logs the verdict beside the answer', async () => {
    await run('auto', UNCHECKED);
    const entry = await answer('deny');
    expect(bashExecute.run).not.toHaveBeenCalled();
    expect(judged).toHaveLength(1);
    expect(entry.approval).toMatchObject({ outcome: 'denied', decidedBy: { kind: 'user' }, asked: true });
    expect(entry.judgeShadow).toEqual({
      model: HAIKU,
      decision: 'allow',
      risk: 'low',
      authorized: 'implied',
      reason: 'Part of the task',
      ms: expect.any(Number),
      cached: false,
    });
  });

  it('sends the judge only the user text and the call: no assistant prose, no tools', async () => {
    await run('auto', UNCHECKED);
    await answer('once');
    const [request] = judged;
    expect(request.model).toBe(HAIKU);
    expect(request.tools ?? []).toEqual([]);
    expect(request.options?.reasoningEffort).toBe('none');
    const body = String(request.messages?.[1]?.content);
    expect(body).toContain('tidy up the repository');
    expect(body).toContain('git frobnicate');
    expect(body).toContain('git-unlisted');
    expect(body).not.toContain('README');
  });

  const replies: [string, () => Promise<string>, string][] = [
    ['an unparseable reply', async () => 'yes', 'unparseable'],
    ['an error', () => Promise.reject(new Error('502')), 'error'],
  ];
  it.each(replies)('logs %s as a failure and still asks', async (_label, reply, failure) => {
    judgeReply = reply;
    await run('auto', UNCHECKED);
    const entry = await answer('once');
    expect(entry.approval).toMatchObject({ outcome: 'allowed', decidedBy: { kind: 'user' }, asked: true });
    expect(entry.judgeShadow).toMatchObject({ model: HAIKU, decision: 'ask', failure });
  });

  it('never judges a hard-floor call', async () => {
    await run('auto', 'npm publish');
    const entry = await answer('deny');
    expect(judged).toHaveLength(0);
    expect(entry).not.toHaveProperty('judgeShadow');
  });

  it('never judges a call a deny rule refuses', async () => {
    rules = ruleSet({ deny: ['Bash(git frobnicate)'] });
    await run('auto', UNCHECKED);
    await awaitCall('c1', 'denied');
    await vi.waitUntil(() => logged.length === 1, { timeout: 5000, interval: 5 });
    expect(judged).toHaveLength(0);
    expect(logged[0]).not.toHaveProperty('judgeShadow');
  });

  it('never judges a call an ask rule holds', async () => {
    rules = ruleSet({ ask: ['Bash(git frobnicate)'] });
    await run('auto', UNCHECKED);
    await answer('deny');
    expect(judged).toHaveLength(0);
  });

  it('never judges a call the mode already runs', async () => {
    await run('auto', 'touch made.txt');
    await awaitCall('c1', 'done');
    expect(judged).toHaveLength(0);
  });

  it('never judges in Ask mode', async () => {
    await run('ask', UNCHECKED);
    await answer('deny');
    expect(judged).toHaveLength(0);
  });
});
