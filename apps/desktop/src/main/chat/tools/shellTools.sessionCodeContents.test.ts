import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OUTSIDE_SANDBOX_RULE } from '@shared/permissions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideCall } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, DESKTOP_USER_SOURCE_ID, parseRule, PermissionRuleSet } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { recordSessionWrite } from './sessionScripts';
import { recordContentWrites, shellApproval } from './shellTools';
import type { ToolContext } from './types';

// The approval decision never runs sandbox-exec, so the full profile is reached on every platform with the check faked.
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

const UNCHECKED = 'session-code-unchecked';

describe('the contents of a chat-written script under a saved OutsideSandbox rule', () => {
  let base: string;
  let root: string;
  let calls = 0;
  let sessions = 0;
  let sessionId: string;

  const context = (sandbox: boolean): ToolContext =>
    ({
      roots: [root],
      workingDirectory: root,
      signal: new AbortController().signal,
      sessionId,
      callId: `call-${++calls}`,
      ...(sandbox ? { shellSandbox: true } : {}),
    }) as ToolContext;

  const chatWrote = async (name: string, body: string): Promise<void> => {
    await writeFile(join(root, name), body, { mode: 0o755 });
    await recordSessionWrite({ sessionId } as ToolContext, join(root, name));
  };

  const git = (folder: string, ...args: string[]): void => {
    execFileSync('git', ['-C', folder, ...args]);
  };

  const savedRule = (): PermissionRuleSet => {
    const parsed = parseRule(OUTSIDE_SANDBOX_RULE, { native: true, list: 'allow' });
    if (!parsed.ok) throw new Error(parsed.reason);
    const source = { id: DESKTOP_USER_SOURCE_ID, label: 'Desktop rules' };
    const rule = compileRule(parsed.rule, 'allow', source, { home: base, root: base, cwd: base });
    return new PermissionRuleSet(rule ? [rule] : []);
  };

  const decided = async (command: string): Promise<{ verdict: string; codes: readonly string[] }> => {
    const call = context(false);
    const input = { command };
    const prompt = await shellApproval('bash_execute', input, call);
    const subject = await resolveSubject(permissionSubject({ name: 'bash_execute', input }, prompt, call));
    const { decision } = decideCall({
      name: 'bash_execute',
      prompt,
      subject,
      command,
      rules: savedRule(),
      mode: 'auto',
      looping: false,
      sessionId,
    });
    return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [] };
  };

  /** The call approved and started: its approval, then the record its run makes. Nothing is executed. */
  const approvedRun = async (command: string, sandbox: boolean): Promise<void> => {
    const call = context(sandbox);
    const prompt = await shellApproval('bash_execute', { command }, call);
    expect(prompt.sandboxed === true).toBe(sandbox);
    await recordContentWrites(call, { sessionId, callId: call.callId, tool: 'bash_execute', cwd: '', command });
  };

  beforeEach(async () => {
    sessionId = `session-code-contents-${++sessions}`;
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-session-contents-')));
    root = join(base, 'project');
    await mkdir(root);
    execFileSync('git', ['init', '-q', root]);
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  describe('a write to a git hooks folder', () => {
    it.each([
      ['a redirect', 'echo ls > tools/hooks/pre-commit\n'],
      ['a copy', 'cp notes.txt tools/hooks/pre-commit\n'],
      ['a folder copied over its parent', 'cp -R other/. tools\n'],
    ])('asks for the folder core.hooksPath names, by %s', async (_, body) => {
      await mkdir(join(root, 'tools', 'hooks'), { recursive: true });
      await mkdir(join(root, 'other'));
      await mkdir(join(root, 'bin'));
      git(root, 'config', 'core.hooksPath', 'tools/hooks');
      await chatWrote('bin/setup.sh', body);
      expect(await decided('bash bin/setup.sh')).toMatchObject({
        verdict: 'ask',
        codes: expect.arrayContaining([UNCHECKED]),
      });
    });

    it('asks for the hooks folder of another repository the script writes in', async () => {
      const other = join(root, 'packages', 'other');
      await mkdir(join(other, 'tools', 'hooks'), { recursive: true });
      execFileSync('git', ['init', '-q', other]);
      git(other, 'config', 'core.hooksPath', 'tools/hooks');
      await chatWrote('setup.sh', 'echo ls > packages/other/tools/hooks/pre-commit\n');
      expect(await decided('bash setup.sh')).toMatchObject({ verdict: 'ask' });
    });

    it('runs a write to the same path when git keeps its hooks elsewhere', async () => {
      await mkdir(join(root, 'tools', 'hooks'), { recursive: true });
      await chatWrote('setup.sh', 'echo ls > tools/hooks/pre-commit\n');
      expect(await decided('bash setup.sh')).toMatchObject({ verdict: 'allow' });
    });
  });

  describe('what an approved run records', () => {
    it.each([
      ['inside the sandbox', true, 'echo 1 > made.js\n'],
      ['outside the sandbox', false, 'echo 1 > made.js\n'],
      ['with contents read only in part', false, 'echo 1 > made.js\n"$TOOL" build\n'],
      ['inside the sandbox with contents read only in part', true, 'echo 1 > made.js\n"$TOOL" build\n'],
    ])('counts a file the contents wrote %s in a later call', async (_, sandbox, body) => {
      await chatWrote('setup.sh', body);
      await approvedRun('bash setup.sh', sandbox);
      await writeFile(join(root, 'made.js'), '1\n');
      expect(await decided('node made.js')).toMatchObject({ verdict: 'ask' });
    });

    it('records nothing for a call that never ran', async () => {
      await chatWrote('setup.sh', 'echo 1 > made.js\n');
      await shellApproval('bash_execute', { command: 'bash setup.sh' }, context(true));
      await writeFile(join(root, 'made.js'), '1\n');
      expect(await decided('node made.js')).toMatchObject({ verdict: 'allow' });
    });
  });

  describe('arguments the call passes', () => {
    it.each([
      ['gh pr "$1" 5\n', 'bash setup.sh view'],
      ['gh pr ${1} 5\n', './setup.sh view'],
      ['gh "$@"\n', 'bash setup.sh pr view 5'],
      ['gh $*\n', '. ./setup.sh pr view 5'],
      ['gh pr "${1:-list}"\n', 'nohup bash setup.sh view'],
      ['a=$1\ngh pr "$a" 5\n', 'timeout 5 bash setup.sh view'],
      ['for a; do gh pr "$a" 5; done\n', 'bash setup.sh view'],
      ['gh pr "$1" 5\n', 'bash setup.sh view > log.txt'],
      ['gh pr "$1" 5\n', 'bash setup.sh ">view"'],
    ])('asks when the contents use them: %j run by %j', async (body, command) => {
      await chatWrote('setup.sh', body);
      expect(await decided(command)).toMatchObject({ verdict: 'ask', codes: expect.arrayContaining([UNCHECKED]) });
    });

    it.each([
      ['ls\n', 'bash setup.sh notes.txt'],
      ["awk '{print $1}' notes.txt\n", 'bash setup.sh notes.txt'],
      ['gh pr "$1" 5\n', 'bash setup.sh'],
      ['gh pr "$1" 5\n', 'bash setup.sh > log.txt'],
      ['gh pr "$1" 5\n', 'bash setup.sh 2>&1'],
    ])('runs when there are none or the contents ignore them: %j run by %j', async (body, command) => {
      await chatWrote('setup.sh', body);
      expect(await decided(command)).toMatchObject({ verdict: 'allow' });
    });
  });

  it.skipIf(process.platform === 'win32')('asks at once for a script that is a named pipe', async () => {
    execFileSync('mkfifo', [join(root, 'setup.sh')]);
    await recordSessionWrite({ sessionId } as ToolContext, join(root, 'setup.sh'));
    expect(await decided('bash setup.sh')).toMatchObject({
      verdict: 'ask',
      codes: expect.arrayContaining([UNCHECKED]),
    });
  });
});
