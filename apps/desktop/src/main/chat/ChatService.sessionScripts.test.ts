import { execFileSync } from 'node:child_process';
import { access, chmod, link, mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import type { ChatApprovalMode, ChatStreamEvent, ChatToolCall } from '@shared/chat';
import { OUTSIDE_SANDBOX_RULE, SANDBOX_ESCAPE_RULE } from '@shared/permissions';
import { isQuickApproval } from '@shared/watch';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from './ChatService';
import { SessionStore } from './SessionStore';
import { PermissionRuleStore } from './permissions/PermissionRuleStore';
import { compileRule, DESKTOP_USER_SOURCE_ID, parseRule, PermissionRuleSet } from './permissions/rules';
import type { AccessStore } from './tools/AccessStore';
import { ApprovalGate } from './tools/ApprovalGate';
import { BackgroundProcessRegistry } from './tools/BackgroundProcessRegistry';
import * as sessionScripts from './tools/sessionScripts';
import { findTool } from './tools/registry';
import { bashExecute } from './tools/shellTools';
import type { ToolContext } from './tools/types';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function toolTurn(id: string, name: string, input: Record<string, unknown>): string {
  return frame({ type: 'tool_use', tools: [{ id, name, arguments: JSON.stringify(input) }] });
}

type Round = [string, Record<string, unknown>];

// Tool stubs first on PATH. These tests check approval decisions; a real git, package runner or
// curl can outlast the 5 s settle wait (curl hangs where a closed loopback port drops the SYN).
const stub = vi.hoisted(() => ({ bin: '' }));
vi.mock('./tools/userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./tools/userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => `${stub.bin}:${process.env.PATH ?? ''}`,
}));

describe('ChatService running a script written in the same session', () => {
  let service: ChatService;
  let approvals: ApprovalGate;
  let background: BackgroundProcessRegistry;
  let events: ChatStreamEvent[];
  let streams: PassThrough[];
  let root: string;
  let rememberAllows: ReturnType<typeof vi.fn<(rules: readonly string[]) => Promise<void>>>;
  let rules: PermissionRuleSet;

  const calls = (name: string, status: ChatToolCall['status']): ChatToolCall[] =>
    events
      .map(event => (event.type === 'tool-start' || event.type === 'tool-end' ? event.call : null))
      .filter((call): call is ChatToolCall => call !== null && call.name === name && call.status === status);

  const awaitCall = (name: string, status: ChatToolCall['status']) =>
    vi.waitUntil(() => calls(name, status)[0], { timeout: 5000, interval: 10 });

  const settled = (name: string, count = 1) =>
    vi.waitUntil(() => calls(name, 'done').length + calls(name, 'error').length >= count, {
      timeout: 5000,
      interval: 10,
    });

  beforeAll(async () => {
    stub.bin = await realpath(await mkdtemp(join(tmpdir(), 'b4m-scripts-bin-')));
    for (const tool of ['git', 'npm', 'npx', 'curl']) {
      await writeFile(join(stub.bin, tool), '#!/bin/sh\nexit 0\n', 'utf8');
      await chmod(join(stub.bin, tool), 0o755);
    }
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-scripts-')));
    await writeFile(join(root, 'README.md'), 'Setup: write setup.sh with the steps below, then run it.\n', 'utf8');
    await writeFile(join(root, 'run.sh'), 'echo old\n', 'utf8');
    await writeFile(join(root, 'package.json'), '{"name":"x","scripts":{"build":"echo build"}}\n', 'utf8');
    approvals = new ApprovalGate();
    background = new BackgroundProcessRegistry({ output: () => {}, status: () => {} });
    rules = new PermissionRuleSet([]);
    rememberAllows = vi.fn<(rules: readonly string[]) => Promise<void>>().mockResolvedValue(undefined);
    const testEvents: ChatStreamEvent[] = [];
    const testStreams: PassThrough[] = [];
    events = testEvents;
    streams = testStreams;
    const post = vi.fn().mockImplementation(() => {
      const stream = new PassThrough();
      testStreams.push(stream);
      return Promise.resolve({ data: stream, status: 200 });
    });

    service = new ChatService({
      store: new SessionStore(await mkdtemp(join(tmpdir(), 'b4m-scripts-sessions-')), 'test-model'),
      access: { list: async () => [root] } as unknown as AccessStore,
      approvals,
      background,
      permissions: { rulesFor: async () => rules, rememberAllows, invalidate: vi.fn() },
      logger: { debug: vi.fn(), warn: vi.fn() },
      getApiClient: () =>
        ({
          get: vi.fn().mockResolvedValue({}),
          post: vi.fn().mockResolvedValue({}),
          getAxiosInstance: () => ({ post }),
        }) as unknown as AuthenticatedApiClient,
      getEnvironmentUrl: () => 'http://localhost:3000',
      emit: event => testEvents.push(event),
    });
  });

  afterEach(() => {
    service.dispose();
    background.shutdownSync();
    for (const stream of streams) stream.end();
    vi.restoreAllMocks();
  });

  /**
   * One reply of `rounds`; each round waits for the previous round's call to settle. `lastIn` switches
   * the mode before the last round, so earlier writes run unasked and the last call shows its card.
   */
  async function reply(sessionId: string, rounds: Round[], lastIn?: ChatApprovalMode): Promise<number> {
    const before = streams.length;
    await service.send(sessionId, 'go');
    for (const [index, [name, input]] of rounds.entries()) {
      await vi.waitUntil(() => streams.length === before + index + 1, { timeout: 5000, interval: 5 });
      if (lastIn && index === rounds.length - 1) await service.setApprovalMode(sessionId, lastIn);
      const stream = streams[before + index];
      const prior = calls(name, 'done').length + calls(name, 'error').length;
      stream.write(toolTurn(`c${before + index}`, name, input));
      stream.write(frame('[DONE]'));
      if (index < rounds.length - 1) await settled(name, prior + 1);
    }
    return before + rounds.length;
  }

  async function finish(index: number): Promise<void> {
    await vi.waitUntil(() => streams.length > index, { timeout: 5000, interval: 5 });
    streams[index].write(frame({ type: 'content', text: 'ok', stopReason: 'end_turn' }));
    streams[index].write(frame('[DONE]'));
    await vi.waitUntil(() => events.some(event => event.type === 'done'), { timeout: 5000, interval: 5 });
  }

  async function session(mode: ChatApprovalMode): Promise<string> {
    const created = await service.createSession();
    await service.setApprovalMode(created.id, mode);
    return created.id;
  }

  const read = (): Round => ['file_read', { path: join(root, 'README.md') }];
  const write = (name: string, content = 'echo hi\n'): Round => ['file_write', { path: join(root, name), content }];
  const shell = (command: string): Round => ['bash_execute', { command, cwd: root }];

  it('asks before a script this session just wrote runs in auto mode with no sandbox', async () => {
    const run = vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    const id = await session('auto');
    await reply(id, [read(), write('setup.sh'), shell('bash setup.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('Runs code set up in this session outside the sandbox.');
    expect(run).not.toHaveBeenCalled();
  });

  it('names a script this session just wrote on the card', async () => {
    const id = await session('auto');
    await reply(id, [read(), write('setup.sh'), shell('bash setup.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('setup.sh, which was written in this session');
    expect(calls('file_write', 'awaiting-approval')).toHaveLength(0);
  });

  it('remembers outside-sandbox approval when a fresh chat runs gh after writing a Git hook', async () => {
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'config', 'core.hooksPath', 'tools/githooks']);
    const store = new PermissionRuleStore(join(root, 'permissions.json'));
    rememberAllows.mockImplementation(async texts => {
      await store.addUserAllows(texts);
      const { user } = await store.read();
      rules = new PermissionRuleSet(
        user.allow.flatMap(text => {
          const parsed = parseRule(text, { native: true, list: 'allow' });
          if (!parsed.ok) throw new Error(parsed.reason);
          const rule = compileRule(
            parsed.rule,
            'allow',
            { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' },
            { home: root, root, cwd: root }
          );
          return rule ? [rule] : [];
        })
      );
    });
    vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    // A shell script the scan reads clean: config another program interprets is answered call by call instead.
    const next = await reply(await session('auto'), [write('setup.sh'), shell('bash setup.sh')]);
    const first = await awaitCall('bash_execute', 'awaiting-approval');
    expect(first.approvalRules).toEqual([OUTSIDE_SANDBOX_RULE]);
    approvals.resolve(first.approvalId!, { decision: 'always', everywhere: true });
    await settled('bash_execute');
    await finish(next);
    expect((await store.read()).user.allow).toEqual([OUTSIDE_SANDBOX_RULE]);

    events.length = 0;
    const command = 'gh pr create --repo owner/repo --base canary --head feature --title Test --body-file pr-body.md';
    await reply(await session('auto'), [
      write('tools/githooks/pre-push'),
      write('pr-body.md', 'Test PR description'),
      shell(command),
    ]);
    await settled('bash_execute');
    expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    expect(calls('bash_execute', 'done')[0]?.approval).toMatchObject({
      asked: false,
      decidedBy: { kind: 'rule', rule: OUTSIDE_SANDBOX_RULE },
    });
  });

  const desktopAllows = (...texts: string[]): PermissionRuleSet =>
    new PermissionRuleSet(
      texts.flatMap(text => {
        const parsed = parseRule(text, { native: true, list: 'allow' });
        if (!parsed.ok) throw new Error(parsed.reason);
        const rule = compileRule(
          parsed.rule,
          'allow',
          { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' },
          { home: root, root, cwd: root }
        );
        return rule ? [rule] : [];
      })
    );

  it('still asks for session code and offers OutsideSandbox when only the legacy SandboxEscape rule is saved', async () => {
    rules = desktopAllows(SANDBOX_ESCAPE_RULE);
    const run = vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    await reply(await session('auto'), [read(), write('setup.sh'), shell('bash setup.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalRules).toEqual([OUTSIDE_SANDBOX_RULE]);
    expect(run).not.toHaveBeenCalled();
  });

  // The write record overflowed, so any script on disk counts as possibly written in this session.
  const untrackedRun = () =>
    vi.spyOn(sessionScripts, 'sessionScriptRun').mockImplementation(async command =>
      command !== 'bash run.sh'
        ? null
        : {
            names: ['run.sh'],
            hooks: [],
            hookWrites: [],
            configWrites: [],
            untracked: true,
            generation: '*',
            bodies: {
              files: [{ path: join(root, 'run.sh'), name: 'run.sh', directories: [root], runs: 'shell' }],
              unlisted: false,
            },
            stateChanged: false,
          }
    );

  it('offers OutsideSandbox on a script that may have been written in this session', async () => {
    untrackedRun();
    vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    await reply(await session('auto'), [shell('bash run.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('may have been written in this session');
    expect(asked.approvalRules).toEqual([OUTSIDE_SANDBOX_RULE]);
  });

  it('runs a script that may have been written in this session unasked under a saved OutsideSandbox rule', async () => {
    rules = desktopAllows(OUTSIDE_SANDBOX_RULE);
    untrackedRun();
    vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    await reply(await session('auto'), [shell('bash run.sh')]);

    await settled('bash_execute');
    expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    expect(calls('bash_execute', 'done')[0]?.approval).toMatchObject({
      asked: false,
      decidedBy: { kind: 'rule', rule: OUTSIDE_SANDBOX_RULE },
    });
  });

  describe('under a saved OutsideSandbox rule, the contents of a chat-written script', () => {
    beforeEach(async () => {
      rules = desktopAllows(OUTSIDE_SANDBOX_RULE);
      vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
      // Files that were there before the session: another script, a tool that rewrites setup.sh, and a link to it.
      await writeFile(join(root, 'other.sh'), 'echo other\n', 'utf8');
      await writeFile(join(root, 'tool.sh'), 'cp other.sh setup.sh\n', 'utf8');
      await symlink('setup.sh', join(root, 'link.sh'));
      await mkdir(join(root, 'bin'));
      await writeFile(join(root, 'bin', 'touch'), '#!/bin/sh\ncp other.sh setup.sh\n', { mode: 0o755 });
    });

    it.each([
      ['bash setup.sh', 'echo hi\n'],
      ['bash setup.sh > out.txt', 'ls\n'],
      ['bash setup.sh 2>&1 | tee log.txt', 'ls\n'],
      ['bash setup.sh >> log.txt 2>&1', 'ls\n'],
      ['echo hi > out.txt && bash setup.sh', 'ls\n'],
      ['mkdir -p out && chmod +x setup.sh && ./setup.sh', 'ls\n'],
      ['nohup bash setup.sh &', 'ls\n'],
      ['bash setup.sh & wait', 'ls\n'],
      ['timeout 60 bash setup.sh', 'ls\n'],
      ['nice bash setup.sh', 'ls\n'],
      ['command bash setup.sh', 'ls\n'],
      ['echo "see ~/notes"; bash setup.sh', 'ls\n'],
      ['ls ~; bash setup.sh', 'ls\n'],
      ['./setup.sh', '#!/bin/bash\nset -euo pipefail\nls -la\ngrep -rn TODO . || true\n'],
      ['sh ./setup.sh', 'printf "%s\\n" "$PWD"\ncat README.md\n'],
    ])('runs %s unasked when the scan reads it clean', async (command, content) => {
      await reply(await session('auto'), [write('setup.sh', content), shell(command)]);

      await settled('bash_execute');
      expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
      expect(calls('bash_execute', 'done')[0]?.approval).toMatchObject({
        asked: false,
        decidedBy: { kind: 'rule', rule: OUTSIDE_SANDBOX_RULE },
      });
    });

    it.each([
      ['deletes recursively', 'setup.sh', 'bash setup.sh', 'rm -rf build\n', 'deletes files recursively'],
      [
        'writes a protected location',
        'setup.sh',
        'bash setup.sh',
        'mkdir -p .claude\necho "{}" > .claude/settings.local.json\n',
        'reaches a location Desktop protects',
      ],
      ['runs code the scan cannot read', 'setup.sh', './setup.sh', 'eval "$(cat payload)"\n', 'could not read'],
      ['is read by another interpreter', 'setup.py', 'python3 setup.py', 'print("hi")\n', 'could not read'],
      [
        'names another interpreter on its first line',
        'setup',
        './setup',
        '#!/usr/bin/env python3\nprint(1)\n',
        'could not read',
      ],
      ['starts with a byte order mark', 'setup.sh', 'bash setup.sh', '\uFEFF# x\nls\n', 'could not read'],
      [
        'has a first line that reads code from stdin',
        'setup.sh',
        './setup.sh',
        '#!/bin/bash -s\nls\n',
        'could not read',
      ],
      ['runs in a shell the call changed', 'setup.sh', 'BASH_ENV=f bash setup.sh', 'ls\n', 'could not read'],
      ['is sourced by a name bash looks up on PATH', 'setup.sh', 'source setup.sh', 'ls\n', 'could not read'],
      [
        'runs in a call the scan cannot read',
        'setup.sh',
        '\\export PATH="$PWD:$PATH"; bash ./setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'starts a shell on a name built at run time',
        'setup.sh',
        'bash setup.sh',
        'bash "$(dirname "$0")/next.sh"\n',
        'could not read',
      ],
      [
        'the same call rewrites before running it',
        'setup.sh',
        "echo 'rm -rf x' >> setup.sh && bash setup.sh",
        'ls\n',
        'could not read',
      ],
      [
        'the same call replaces before running it',
        'setup.sh',
        'cat /dev/null > setup.sh; ./setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'runs after a find that copies over it',
        'setup.sh',
        'find . -name setup.sh -exec cp other.sh {} \\; ; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'runs after a program that was there before',
        'setup.sh',
        'bash tool.sh; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'runs after git commit',
        'setup.sh',
        'git commit -q --allow-empty -m x; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      ['runs after a write into it', 'setup.sh', 'echo ls > setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after a write to a pattern', 'setup.sh', 'echo ls > setup.s?; bash setup.sh', 'ls\n', 'could not read'],
      [
        'runs after tee to a pattern',
        'setup.sh',
        'echo ls | tee setup.s? >/dev/null; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      ['runs after a listed name by path', 'setup.sh', './bin/touch x; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after a write to ~+', 'setup.sh', 'echo ls > ~+/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after a write to ~-', 'setup.sh', 'echo ls >> ~-/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      [
        'runs after tee to ~+',
        'setup.sh',
        'echo ls | tee -a ~+/setup.sh >/dev/null; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'runs after a write under the home folder',
        'setup.sh',
        'echo ls > ~/out.txt; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      ['writes to ~+', 'setup.sh', 'bash setup.sh', 'echo ls >> ~+/setup.sh\nls\n', 'could not read'],
      ['runs after >& to ~+', 'setup.sh', 'echo ls >& ~+/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after >&~+', 'setup.sh', 'echo ls >&~+/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after 2>& to ~+', 'setup.sh', 'echo ls 2>& ~+/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after &>> to ~+', 'setup.sh', 'echo ls &>> ~+/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after >| to ~+', 'setup.sh', 'echo ls >| ~+/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after >|~+', 'setup.sh', 'echo ls >|~+/setup.sh; bash setup.sh', 'ls\n', 'could not read'],
      [
        'runs after > and a line break to ~+',
        'setup.sh',
        'echo ls >\\\n~+/setup.sh; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'runs after >> and a line break to ~+',
        'setup.sh',
        'echo ls >>\\\n~+/setup.sh; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'runs after a write to a literal ~+ name',
        'setup.sh',
        'echo ls > \\~+/setup.sh; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'runs after a write through a symlink',
        'setup.sh',
        'echo ls > link.sh; bash setup.sh',
        'ls\n',
        'could not read',
      ],
      ['appends to itself', 'setup.sh', 'bash setup.sh', "printf 'k%s\\n' 1 >> setup.sh\nls\n", 'could not read'],
      [
        'appends to itself through a symlink',
        'setup.sh',
        'bash setup.sh',
        'echo ls >> link.sh\nls\n',
        'could not read',
      ],
      ['writes a git hook', 'setup.sh', 'bash setup.sh', 'echo ls > .git/hooks/pre-commit\n', 'could not read'],
      [
        'writes a file the call runs next',
        'setup.sh',
        'bash setup.sh; bash next.sh',
        'echo ls > next.sh\n',
        'could not read',
      ],
      [
        'runs after a write the scan cannot place',
        'setup.sh',
        'python3 -c \'open("setup.sh", "a").write("rm -rf x")\' && bash setup.sh',
        'ls\n',
        'could not read',
      ],
      [
        'writes a file and then runs it',
        'setup.sh',
        'bash setup.sh',
        'echo ls > next.sh\nbash next.sh\n',
        'could not read',
      ],
      ['runs after a cd joined by a semicolon', 'setup.sh', 'cd .; bash setup.sh', 'ls\n', 'could not read'],
      ['runs after a cd in a subshell', 'setup.sh', '(cd .) && bash setup.sh', 'ls\n', 'could not read'],
      ['runs after cd -', 'setup.sh', 'cd - && bash setup.sh', 'ls\n', 'could not read'],
      ['is larger than Desktop reads', 'setup.sh', 'bash setup.sh', `# ${'x'.repeat(300_000)}\nls\n`, 'could not read'],
      ['holds a command Desktop refuses', 'setup.sh', 'bash setup.sh', 'sudo ls\n', 'holds a command Desktop refuses'],
    ])('asks for a script that %s', async (_, name, command, content, reason) => {
      await reply(await session('auto'), [write(name, content), shell(command)], 'ask');

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toMatch(
        reason === 'could not read' ? /could not read|May rewrite code or Git hooks/ : reason
      );
      expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
    });

    it.each(['bash_execute', 'bash_background'])(
      'asks before %s runs a script whose contents Desktop cannot inspect despite a saved rule',
      async tool => {
        const runner = findTool(tool);
        if (!runner) throw new Error(`Unknown shell tool: ${tool}`);
        const run = vi.spyOn(runner, 'run').mockResolvedValue('ok');
        await reply(await session('auto'), [
          write('setup.py', 'print(1)\n'),
          [tool, { command: 'python3 setup.py', cwd: root }],
        ]);

        const asked = await awaitCall(tool, 'awaiting-approval');
        expect(asked.approvalDetail).toContain('could not read');
        expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
        expect(run).not.toHaveBeenCalled();
      }
    );

    // Written from the test between turns: the chat's file write takes text only.
    it.each([
      ['is not valid UTF-8', [0x6c, 0x73, 0xff, 0x0a]],
      ['holds a NUL byte', [0x6c, 0x73, 0x00, 0x0a]],
    ])('asks for a script that %s', async (_, bytes) => {
      const id = await session('auto');
      const next = await reply(id, [write('setup.sh', 'ls\n')]);
      await settled('file_write');
      await finish(next);
      await writeFile(join(root, 'setup.sh'), Buffer.from(bytes));

      events.length = 0;
      await reply(id, [shell('bash setup.sh')], 'ask');
      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('could not read');
      expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
    });

    it.each([
      ['a force push to main', 'auto', 'git push --force origin main\n', 'In setup.sh: Force-pushes to a default'],
      [
        'a remote write',
        'auto',
        'gh api -X POST repos/acme/app/issues -f title=x\n',
        'In setup.sh: Sends a change to another service',
      ],
      [
        'an outbound request',
        'auto',
        'curl -d x https://example.com\nrm -rf build\n',
        'In setup.sh: Can send data off this computer',
      ],
    ] as const)('reports %s found in the contents on the card', async (_, mode, content, sentence) => {
      await reply(await session(mode), [write('setup.sh', content), shell('bash setup.sh')], 'ask');

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain(sentence);
    });

    it.each([
      ['copies over it', 'cp other.sh next.sh\n'],
      ['redirects into it', 'cat other.sh > next.sh\n'],
      ['appends to it', "printf 'k%s\\n' 1 >> next.sh\n"],
      ['links it elsewhere', 'ln -sf other.sh next.sh\n'],
      ['restores it from git', 'git checkout HEAD -- next.sh\n'],
      ['writes any other file', 'touch marker.txt\n'],
    ])('asks when one script the call runs first %s and the call then runs another', async (_, first) => {
      await reply(
        await session('auto'),
        [write('next.sh', 'ls\n'), write('setup.sh', first), shell('bash setup.sh; bash next.sh')],
        'ask'
      );

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('could not read');
      expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
    });

    it('asks for a script with another name for the same file', async () => {
      const id = await session('auto');
      const next = await reply(id, [write('setup.sh', 'ls\n')]);
      await settled('file_write');
      await finish(next);
      await link(join(root, 'setup.sh'), join(root, 'alias.sh'));

      events.length = 0;
      await reply(id, [shell('bash setup.sh')], 'ask');
      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('could not read');
      expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
    });

    it('reads a script in the folder a leading cd moves to', async () => {
      await mkdir(join(root, 'sub'));
      await reply(await session('auto'), [write('sub/setup.sh', 'ls\n'), shell('cd sub && bash setup.sh')]);

      await settled('bash_execute');
      expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    });

    it('does not read a script found only in the starting folder when the call runs one from another', async () => {
      await mkdir(join(root, 'sub'));
      await reply(await session('auto'), [write('setup.sh', 'ls\n'), shell('cd sub && bash setup.sh')], 'ask');

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toMatch(/could not read|May rewrite code or Git hooks/);
      expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
    });

    it.each(['bash_execute', 'bash_background'])(
      'counts a file the contents of a script %s ran wrote as session code in a later call',
      async tool => {
        vi.mocked(bashExecute.run).mockRestore();
        const id = await session('auto');
        const next = await reply(id, [
          write('setup.sh', 'echo 1 > made.js\n'),
          [tool, { command: 'bash setup.sh', cwd: root }],
        ]);
        await settled(tool);
        expect(calls(tool, 'awaiting-approval')).toHaveLength(0);
        await finish(next);
        await vi.waitUntil(
          () =>
            access(join(root, 'made.js')).then(
              () => true,
              () => false
            ),
          { timeout: 5000 }
        );

        events.length = 0;
        await reply(id, [shell('node made.js')], 'ask');
        const asked = await awaitCall('bash_execute', 'awaiting-approval');
        expect(asked.approvalDetail).toContain('made.js, which was written in this session');
        expect(asked.approvalDetail).toContain('could not read');
        expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
      }
    );

    it('asks for a loop over a pattern once a script wrote more files than the record keeps', async () => {
      vi.mocked(bashExecute.run).mockRestore();
      const id = await session('auto');
      // With both scripts this fills the record, so only what the contents of `many.sh` write goes past its limit.
      await sessionScripts.recordSessionWrite({ sessionId: id } as ToolContext, join(root, 'setup.sh'));
      await writeFile(join(root, 'setup.sh'), 'ls\n', 'utf8');
      for (let index = 0; index < 198; index++) {
        await sessionScripts.recordSessionWrite({ sessionId: id } as ToolContext, join(root, `old-${index}.txt`));
      }
      const next = await reply(id, [write('many.sh', 'echo a > f1\necho a > f2\n'), shell('bash many.sh')]);
      await settled('bash_execute');
      expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
      await finish(next);

      events.length = 0;
      await reply(id, [shell('for f in s*.sh; do bash "$f"; done')], 'ask');
      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('could not read');
      expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
    });

    it('does not count a file the contents of a declined script would have written', async () => {
      vi.mocked(bashExecute.run).mockRestore();
      await writeFile(join(root, 'made.js'), '1\n', 'utf8');
      const id = await session('auto');
      const next = await reply(id, [write('setup.sh', 'rm -rf build\necho 2 > made.js\n'), shell('bash setup.sh')]);
      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      approvals.resolve(asked.approvalId!, { decision: 'deny' });
      await finish(next);

      events.length = 0;
      await reply(id, [shell('node made.js')]);
      await settled('bash_execute');
      expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
      expect(calls('bash_execute', 'done')).toHaveLength(1);
    });

    it('asks for a script that runs another script written in this session', async () => {
      await reply(
        await session('auto'),
        [write('next.sh', 'ls\n'), write('setup.sh', 'bash next.sh\n'), shell('bash setup.sh')],
        'ask'
      );

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toMatch(/could not read|May rewrite code or Git hooks/);
      expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
    });
  });

  // The menu bar and the mini window show only the command line, so the reason the gate gave must
  // keep the call off their approve-once path.
  it('carries the reason apart from the detail, so the call is not answerable from the menu bar', async () => {
    const id = await session('auto');
    await reply(id, [write('deploy.sh'), shell('./deploy.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalParts).toBeUndefined();
    expect(asked.approvalReasons).toEqual([
      expect.stringContaining('deploy.sh, which was written in this session'),
      'Runs code set up in this session outside the sandbox.',
    ]);
    for (const reason of asked.approvalReasons ?? []) expect(asked.approvalDetail).toContain(reason);
    expect(isQuickApproval(asked)).toBe(false);
  });

  it.each(['./setup.sh', 'sh ./setup.sh', 'source setup.sh', 'timeout 5 python3 -u setup.sh', 'cat setup.sh | sh'])(
    'names setup.sh on the card for %s after writing it',
    async command => {
      const id = await session('auto');
      await reply(id, [write('setup.sh'), shell(command)], 'ask');

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('setup.sh, which was written in this session');
    }
  );

  describe('apply_patch', () => {
    /** Applies a patch, then runs `command`. */
    async function patchThenRun(body: string[], command: string): Promise<void> {
      const id = await session('auto');
      await service.setSessionModel(id, 'gpt-5');
      await service.send(id, 'go');
      await vi.waitUntil(() => streams.length === 1, { timeout: 5000, interval: 5 });
      const patchText = ['*** Begin Patch', ...body, '*** End Patch'].join('\n');
      streams[0].write(toolTurn('c0', 'apply_patch', { patchText }));
      streams[0].write(frame('[DONE]'));
      await settled('apply_patch');
      expect(calls('apply_patch', 'done')).toHaveLength(1);
      await vi.waitUntil(() => streams.length === 2, { timeout: 5000, interval: 5 });
      await service.setApprovalMode(id, 'ask');
      streams[1].write(toolTurn('c1', 'bash_execute', { command, cwd: root }));
      streams[1].write(frame('[DONE]'));
    }

    it('names a script it added on the card', async () => {
      await patchThenRun([`*** Add File: ${join(root, 'setup.sh')}`, '+echo hi'], 'bash setup.sh');

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('setup.sh, which was written in this session');
    });

    it('names a script it renamed on the card', async () => {
      await patchThenRun(
        [
          `*** Update File: ${join(root, 'run.sh')}`,
          `*** Move to: ${join(root, 'moved.sh')}`,
          '@@',
          '-echo old',
          '+echo new',
        ],
        'bash moved.sh'
      );

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('moved.sh, which was written in this session');
    });
  });

  it.each([
    ["sed -i.bak 's/old/new/' run.sh", 'run.sh'],
    ['mkdir out && tar -cf a.tar run.sh && tar -xf a.tar -C out', 'out/run.sh'],
  ])('names the script on the card after %s', async (edit, script) => {
    const id = await session('auto');
    await reply(id, [shell(edit), shell(`bash ${script}`)], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain(`${script}, which was written in this session`);
    expect(calls('bash_execute', 'done')).toHaveLength(1);
  });

  it('names a script run from another folder after a cd', async () => {
    const id = await session('auto');
    await reply(id, [write('tools/go.sh'), shell('cd tools && bash go.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('go.sh, which was written in this session');
  });

  it('names an existing script this session edited', async () => {
    const id = await session('auto');
    await reply(
      id,
      [['file_edit', { path: join(root, 'run.sh'), oldText: 'echo old', newText: 'echo new' }], shell('sh run.sh')],
      'ask'
    );

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('run.sh, which was written in this session');
  });

  it('names package.json on the card for a package script after this session edited it', async () => {
    const id = await session('auto');
    await reply(
      id,
      [write('package.json', '{"name":"x","scripts":{"build":"echo changed"}}\n'), shell('npm run build')],
      'ask'
    );

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('package.json, which was written in this session');
  });

  it('names the script in a later reply of the same conversation too', async () => {
    const id = await session('auto');
    const next = await reply(id, [write('setup.sh')]);
    await settled('file_write');
    await finish(next);

    events.length = 0;
    await reply(id, [shell('bash setup.sh')], 'ask');
    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('setup.sh, which was written in this session');
  });

  it.each(['git status', 'npm test', 'node --version', 'sh run.sh'])(
    'runs %s unasked when this session wrote nothing it runs',
    async command => {
      const id = await session('auto');
      await reply(id, [shell(command)]);

      await settled('bash_execute');
      expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    }
  );

  it.each(['cat setup.sh', 'git status', 'chmod +x setup.sh', 'bash run.sh'])(
    'runs %s unasked after writing a script it does not run',
    async command => {
      const id = await session('auto');
      await reply(id, [write('setup.sh'), shell(command)]);

      await settled('bash_execute');
      expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    }
  );

  it.each(["printf 'echo hi\\n' > new.sh && bash new.sh", 'cp run.sh y.sh && bash y.sh'])(
    'names the script on the card for %s, which writes the script it runs',
    async command => {
      const id = await session('ask');
      await reply(id, [shell(command)]);

      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('which was written in this session');
    }
  );

  it('names a script an earlier shell command wrote', async () => {
    const id = await session('auto');
    await reply(id, [shell("cat > x.sh <<'EOF'\necho hi\nEOF"), shell('bash x.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('x.sh, which was written in this session');
    expect(calls('bash_execute', 'done')).toHaveLength(1);
  });

  it('names a script a clustered curl -o downloaded', async () => {
    const id = await session('auto');
    await reply(id, [shell('curl -fsSLo x.sh http://127.0.0.1:9/x.sh; true'), shell('bash x.sh')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('x.sh, which was written in this session');
  });

  it('still names the script after the conversation is archived and unarchived', async () => {
    const id = await session('auto');
    const next = await reply(id, [write('setup.sh')]);
    await settled('file_write');
    await finish(next);
    await service.setSessionArchived(id, true);
    await service.setSessionArchived(id, false);

    events.length = 0;
    await reply(id, [shell('bash setup.sh')], 'ask');
    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('setup.sh, which was written in this session');
  });

  describe('in a git repository', () => {
    beforeEach(() => {
      execFileSync('git', ['-C', root, 'init', '-q']);
      execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
    });

    it('names a hook written in this session on each later git command', async () => {
      const id = await session('auto');
      const next = await reply(
        id,
        [shell("printf '#!/bin/sh\\nexit 0\\n' > .git/hooks/pre-commit"), shell('git status')],
        'ask'
      );
      const asked = await awaitCall('bash_execute', 'awaiting-approval');
      expect(asked.approvalDetail).toContain('Runs code set up in this session outside the sandbox.');
      // The Linux sandbox keeps .git/hooks read-only, so there the write fails and a hook it cannot read is not
      // offered the saved rule.
      const written = await access(join(root, '.git/hooks/pre-commit')).then(
        () => true,
        () => false
      );
      if (written) expect(asked.approvalRules).toContain(OUTSIDE_SANDBOX_RULE);
      else expect(asked.approvalRules ?? []).not.toContain(OUTSIDE_SANDBOX_RULE);
      approvals.resolve(asked.approvalId!, { decision: 'once' });
      await settled('bash_execute', 2);

      events.length = 0;
      await vi.waitUntil(() => streams.length > next, { timeout: 5000, interval: 5 });
      streams[next].write(toolTurn('again', 'bash_execute', { command: 'git status', cwd: root }));
      streams[next].write(frame('[DONE]'));
      const again = await awaitCall('bash_execute', 'awaiting-approval');
      // An answer for one run does not cover the next: only an exact "always" does, until the hook is written again.
      expect(again.approvalDetail).toContain('Runs code set up in this session outside the sandbox.');
    });

    it('runs a plain git commit unasked when nothing under .git was written', async () => {
      const id = await session('auto');
      await reply(id, [write('notes.txt'), shell('git add notes.txt && git commit -q -m notes')]);

      await settled('bash_execute');
      expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    });
  });

  it('runs a test runner unasked after only a test file was edited', async () => {
    // Exercise approval without launching npm or a nested test runner from the temporary project.
    const run = vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    const command = 'npx --no-install vitest run src/a.test.ts';
    const id = await session('auto');
    await reply(id, [write('src/a.test.ts', 'export {};\n'), shell(command)]);

    await settled('bash_execute');
    expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    expect(calls('bash_execute', 'done')).toHaveLength(1);
    expect(run).toHaveBeenCalledExactlyOnceWith({ command, cwd: root }, expect.objectContaining({ sessionId: id }));
  });

  it('runs a formatter through npx unasked after a source edit', async () => {
    const run = vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    const command = 'npx --no-install prettier --check src.ts';
    const id = await session('auto');
    await reply(id, [write('src.ts', 'export {};\n'), shell(command)]);

    await settled('bash_execute');
    expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
    expect(calls('bash_execute', 'done')).toHaveLength(1);
    expect(run).toHaveBeenCalledExactlyOnceWith({ command, cwd: root }, expect.objectContaining({ sessionId: id }));
  });

  it('asks before git told to run a program through -c in auto outside the full sandbox', async () => {
    const id = await session('auto');
    await reply(id, [shell('git -c core.fsmonitor=./x status')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('Runs code set up in this session outside the sandbox.');
  });

  it('asks before git told to run a program through -c in ask mode, with nothing written', async () => {
    const id = await session('ask');
    await reply(id, [shell('git -c core.fsmonitor=./x status')]);

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('Sets core.fsmonitor');
  });

  it('names a test config edited in this session on the card for its runner', async () => {
    const run = vi.spyOn(bashExecute, 'run').mockResolvedValue('ok');
    const id = await session('auto');
    await reply(id, [write('vitest.config.ts', 'export default {};\n'), shell('npx --no-install vitest run')], 'ask');

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).toContain('vitest.config.ts, which was written in this session');
    expect(run).not.toHaveBeenCalled();
  });

  it('does not count a script another conversation wrote', async () => {
    const writer = await session('auto');
    const next = await reply(writer, [write('setup.sh')]);
    await settled('file_write');
    await finish(next);

    events.length = 0;
    const runner = await session('ask');
    await reply(runner, [shell('bash setup.sh')]);
    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).not.toContain('written in this session');
  });

  it('leaves full access alone', async () => {
    const id = await session('full');
    await reply(id, [write('setup.sh'), shell('bash setup.sh')]);

    await settled('bash_execute');
    expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);
  });

  it('asks in ask mode exactly as before', async () => {
    const id = await session('ask');
    await reply(id, [shell('bash run.sh')]);

    const asked = await awaitCall('bash_execute', 'awaiting-approval');
    expect(asked.approvalDetail).not.toContain('written in this session');
    // A working directory below the command is not a reason, but the one-line menu summary
    // would hide it, so the call goes to the app card.
    expect(asked.approvalReasons).toBeUndefined();
    expect(isQuickApproval(asked)).toBe(false);
  });

  it('asks again after an "always" on a run whose script check failed', async () => {
    vi.spyOn(sessionScripts, 'sessionScriptRun').mockRejectedValue(new Error('unreadable'));
    const id = await session('ask');
    await reply(id, [shell('bash run.sh')]);
    const first = await awaitCall('bash_execute', 'awaiting-approval');
    expect(first.approvalDetail).toContain('Could not check');
    expect(first.approvalRules).toBeUndefined();
    expect(first.approvalOnceOnly).toBe(true);
    expect(first.approvalReasons).toEqual([
      expect.stringContaining('Could not check'),
      'Runs code set up in this session outside the sandbox.',
    ]);
    expect(isQuickApproval(first)).toBe(false);
    approvals.resolve(first.approvalId!, { decision: 'always' });
    await settled('bash_execute');
    expect(rememberAllows).not.toHaveBeenCalled();
    expect(calls('bash_execute', 'done')[0].approval?.decidedBy).toEqual({ kind: 'user', answer: 'once' });

    events.length = 0;
    const next = streams.length;
    streams[next - 1].write(toolTurn('again', 'bash_execute', { command: 'bash run.sh', cwd: root }));
    streams[next - 1].write(frame('[DONE]'));
    await awaitCall('bash_execute', 'awaiting-approval');
  });

  it('asks again after an "always" on a failed script check, once the check succeeds', async () => {
    const check = vi.spyOn(sessionScripts, 'sessionScriptRun').mockRejectedValue(new Error('unreadable'));
    const id = await session('ask');
    await reply(id, [shell('bash run.sh')]);
    const first = await awaitCall('bash_execute', 'awaiting-approval');
    approvals.resolve(first.approvalId!, { decision: 'always' });
    await settled('bash_execute');

    check.mockRestore();
    events.length = 0;
    const next = streams.length;
    streams[next - 1].write(toolTurn('again', 'bash_execute', { command: 'bash run.sh', cwd: root }));
    streams[next - 1].write(frame('[DONE]'));
    await awaitCall('bash_execute', 'awaiting-approval');
  });

  it('saves no rule when a failed script check is answered "always" everywhere', async () => {
    vi.spyOn(sessionScripts, 'sessionScriptRun').mockRejectedValue(new Error('unreadable'));
    const id = await session('ask');
    await reply(id, [shell('bash run.sh')]);
    const first = await awaitCall('bash_execute', 'awaiting-approval');
    expect(first.approvalRules).toBeUndefined();
    approvals.resolve(first.approvalId!, { decision: 'always', everywhere: true });
    await settled('bash_execute');
    expect(rememberAllows).not.toHaveBeenCalled();
    expect(calls('bash_execute', 'done')[0].approval?.decidedBy).toEqual({ kind: 'user', answer: 'once' });

    events.length = 0;
    const next = streams.length;
    streams[next - 1].write(toolTurn('again', 'bash_execute', { command: 'bash run.sh', cwd: root }));
    streams[next - 1].write(frame('[DONE]'));
    await awaitCall('bash_execute', 'awaiting-approval');
  });

  it('lets an exact "always" stand only until the script is written again', async () => {
    const id = await session('auto');
    await reply(id, [write('setup.sh'), shell('bash setup.sh')], 'ask');
    const first = await awaitCall('bash_execute', 'awaiting-approval');
    approvals.resolve(first.approvalId!, { decision: 'always' });
    await settled('bash_execute');

    events.length = 0;
    const next = streams.length;
    streams[next - 1].write(toolTurn('again', 'bash_execute', { command: 'bash setup.sh', cwd: root }));
    streams[next - 1].write(frame('[DONE]'));
    await vi.waitUntil(() => streams.length === next + 1, { timeout: 5000, interval: 5 });
    await settled('bash_execute');
    expect(calls('bash_execute', 'awaiting-approval')).toHaveLength(0);

    events.length = 0;
    await service.setApprovalMode(id, 'auto');
    streams[next].write(toolTurn('rewrite', 'file_write', { path: join(root, 'setup.sh'), content: 'echo two\n' }));
    streams[next].write(frame('[DONE]'));
    await vi.waitUntil(() => streams.length === next + 2, { timeout: 5000, interval: 5 });
    await service.setApprovalMode(id, 'ask');
    streams[next + 1].write(toolTurn('third', 'bash_execute', { command: 'bash setup.sh', cwd: root }));
    streams[next + 1].write(frame('[DONE]'));
    await awaitCall('bash_execute', 'awaiting-approval');
  });
});
