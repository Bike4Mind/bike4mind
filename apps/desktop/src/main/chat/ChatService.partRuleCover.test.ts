import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { mkdtempOutsideTemp } from '../../../vitest.tempRoot';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatApprovalMode, ChatStreamEvent, ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import { SessionStore } from './SessionStore';
import type { ClaudeCodeSettings } from './permissions/ClaudeCodeSettings';
import { PermissionRuleStore } from './permissions/PermissionRuleStore';
import { PermissionService } from './permissions/PermissionService';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';
import { mainCheckoutOf } from './tools/shellTools';

// A stand-in `gh` that exits 0, so no test can reach GitHub whatever it is allowed to run.
const fakeBin = { path: '' };
vi.mock('./tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => `${fakeBin.path}:${process.env.PATH ?? ''}`),
}));

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

const git = (cwd: string, ...args: string[]): void => {
  const config = ['user.name=t', 'user.email=t@example.com', 'commit.gpgsign=false', 'core.hooksPath=/dev/null'];
  execFileSync('git', [...config.flatMap(entry => ['-c', entry]), ...args], { cwd, stdio: 'ignore' });
};

const REVIEW = 'test "$(gh pr view 5 --json headRefOid -q .headRefOid)" = abc && gh pr review 5 --approve --body x';
const RESET = 'git reset --hard HEAD && git log --oneline -2 && gh run view 1';

/**
 * A script whose reasons to stop "Approve for me" belong to single parts: each such part needs an allow rule,
 * and the mode covers the read-only rest. See ApprovalPrompt.byPartWithRules.
 */
describe('ChatService rule and mode cover per part', () => {
  let service: ChatService;
  let approvals: ApprovalGate;
  let permissions: PermissionService;
  let store: SessionStore;
  let events: ChatStreamEvent[];
  let streams: PassThrough[];
  let root: string;
  let sessionsDirectory: string;
  const runningReplies = new Set<string>();
  const sessionIds: string[] = [];

  const calls = (status: ChatToolCall['status']): ChatToolCall[] =>
    events
      .map(event => (event.type === 'tool-start' || event.type === 'tool-end' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.name === 'bash_execute' && call.status === status);

  const awaitCall = (status: ChatToolCall['status']) =>
    vi.waitUntil(() => calls(status)[0], { timeout: 5000, interval: 10 });

  const settled = () => vi.waitUntil(() => calls('done')[0] ?? calls('error')[0], { timeout: 10_000, interval: 10 });

  beforeEach(async () => {
    sessionIds.length = 0;
    runningReplies.clear();
    root = await realpath(await mkdtempOutsideTemp('b4m-part-rules-'));
    fakeBin.path = join(root, 'bin');
    await mkdir(fakeBin.path);
    await writeFile(join(fakeBin.path, 'gh'), '#!/bin/sh\nexit 0\n');
    await chmod(join(fakeBin.path, 'gh'), 0o755);
    const sharedTemporaryDirectory = join(root, 'shared-temp');
    await mkdir(sharedTemporaryDirectory);
    vi.stubEnv('TMPDIR', sharedTemporaryDirectory);
    vi.stubEnv('TMP', sharedTemporaryDirectory);
    vi.stubEnv('TEMP', sharedTemporaryDirectory);
    git(root, 'init', '-q');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'x');

    approvals = new ApprovalGate();
    permissions = new PermissionService({
      store: new PermissionRuleStore(join(root, 'permission-rules.json')),
      claudeCode: {
        loadUser: async () => {},
        loadProject: async () => {},
        filesFor: () => [],
        allFiles: () => [],
        dispose: () => {},
      } as unknown as ClaudeCodeSettings,
      isTrusted: async () => true,
      home: join(root, 'home'),
      protectedRoots: [],
      mainCheckoutOf,
      logger: { warn: vi.fn() },
    });
    await permissions.setShareClaudeCode(false);
    const testEvents: ChatStreamEvent[] = [];
    const testStreams: PassThrough[] = [];
    events = testEvents;
    streams = testStreams;
    const post = vi.fn().mockImplementation(() => {
      const stream = new PassThrough();
      testStreams.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });
    sessionsDirectory = await mkdtemp(join(tmpdir(), 'b4m-part-rules-sessions-'));
    store = new SessionStore(sessionsDirectory, 'test-model');
    service = new ChatService({
      store,
      access: { list: async () => [root] } as unknown as AccessStore,
      approvals,
      permissions,
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          post: vi.fn().mockResolvedValue({ result: 'page' }),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => {
        testEvents.push(event);
        if (event.type === 'done') runningReplies.delete(event.sessionId);
      },
    });
  });

  afterEach(async () => {
    service.dispose();
    for (const stream of streams) stream.end();
    try {
      await vi.waitUntil(() => runningReplies.size === 0, { timeout: 5000, interval: 10 });
      for (const id of sessionIds) await store.delete(id);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(sessionsDirectory, { recursive: true, force: true });
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  async function allow(allowed: string[], asked: string[] = [], denied: string[] = []): Promise<void> {
    await permissions.setRules({ kind: 'user' }, { allow: allowed, ask: asked, deny: denied });
  }

  async function run(command: string, mode: ChatApprovalMode = 'auto'): Promise<void> {
    const created = await store.create('test-model', {});
    sessionIds.push(created.id);
    await service.setApprovalMode(created.id, mode);
    runningReplies.add(created.id);
    const before = streams.length;
    await service.send(created.id, 'go');
    await vi.waitUntil(() => streams.length === before + 1, { timeout: 5000, interval: 5 });
    streams[before].write(
      frame({
        type: 'tool_use',
        tools: [{ id: `c${before}`, name: 'bash_execute', arguments: JSON.stringify({ command, cwd: root }) }],
      })
    );
    streams[before].write(frame('[DONE]'));
  }

  it('runs a checked PR review under a rule for the review, the mode covering its read-only checks', async () => {
    await allow(['Bash(gh pr review *)']);
    await run(REVIEW);

    const ran = await settled();
    expect(calls('awaiting-approval')).toHaveLength(0);
    expect(ran.approval?.decidedBy).toMatchObject({ kind: 'rule', rule: 'Bash(gh pr review *)' });
    expect(ran.approval?.coveredParts).toEqual({ rule: [2], chat: [], mode: [0, 1] });
  });

  it('asks about only the review part of a checked PR review when no rule covers it', async () => {
    await run(REVIEW);

    const card = await awaitCall('awaiting-approval');
    expect(card.approvalParts?.map(part => part.text)).toEqual(['gh pr review 5 --approve --body x']);
  });

  it('runs a reset followed by reads under a rule for the reset', async () => {
    await allow(['Bash(git reset *)']);
    await run(RESET);

    const ran = await settled();
    expect(calls('awaiting-approval')).toHaveLength(0);
    expect(ran.approval?.decidedBy).toMatchObject({ kind: 'rule', rule: 'Bash(git reset *)' });
    expect(ran.approval?.coveredParts).toEqual({ rule: [0], chat: [], mode: [1, 2] });
  });

  it('asks about a reset followed by reads when no rule covers the reset', async () => {
    await allow(['Bash(git log *)', 'Bash(gh run view *)']);
    await run(RESET);

    const card = await awaitCall('awaiting-approval');
    expect(card.approvalParts?.map(part => part.text)).toEqual(['git reset --hard HEAD']);
  });

  it('asks about a part that writes when no rule covers it, whatever covers the write beside it', async () => {
    await allow(['Bash(gh pr review *)']);
    await run('gh pr review 5 --approve --body x && touch y');

    const card = await awaitCall('awaiting-approval');
    expect(card.approvalParts?.map(part => part.text)).toEqual(['touch y']);
  });

  it.each([
    ['sets the environment', 'export X=1 && gh pr review 5 --approve --body x'],
    ['runs code the scan cannot read', 'gh pr review 5 --approve --body x && eval "$Y"'],
    ['has a part the scan cannot follow', 'gh pr review 5 --approve --body x && rm "$TARGET"'],
  ])('still asks about a script that %s', async (_, command) => {
    await allow(['Bash(gh pr review *)']);
    await run(command);

    await awaitCall('awaiting-approval');
  });

  it('still asks about a floor code, even with a rule for its part', async () => {
    await allow(['Bash(git push *)']);
    await run('git push --force origin main && git log');

    await awaitCall('awaiting-approval');
  });

  it('lets an ask rule on a read-only part win', async () => {
    await allow(['Bash(git reset *)'], ['Bash(git log *)']);
    await run(RESET);

    const card = await awaitCall('awaiting-approval');
    expect(card.approvalDetail ?? '').toContain('Bash(git log *)');
  });

  it('lets a deny rule on a read-only part win', async () => {
    await allow(['Bash(gh pr review *)'], [], ['Bash(gh pr view *)']);
    await run(REVIEW);

    const refused = await awaitCall('denied');
    expect(refused.approval?.decidedBy).toMatchObject({ kind: 'rule', rule: 'Bash(gh pr view *)' });
  });
});
