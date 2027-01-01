import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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

  const commit = (): void => {
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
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
        codes: expect.arrayContaining(['session-code-sensitive']),
      });
    });

    it.skipIf(process.platform === 'win32')('asks for a hook that is a link to a file elsewhere', async () => {
      await mkdir(join(root, 'tools', 'hooks'), { recursive: true });
      await writeFile(join(root, 'shared.sh'), 'ls\n');
      await symlink('../../shared.sh', join(root, 'tools', 'hooks', 'pre-commit'));
      git(root, 'config', 'core.hooksPath', 'tools/hooks');
      await chatWrote('setup.sh', 'echo ls > tools/hooks/pre-commit\n');
      expect(await decided('bash setup.sh')).toMatchObject({ verdict: 'ask' });
    });

    it('asks for any write in a repository whose hooks folder git cannot name', async () => {
      git(root, 'config', 'core.hooksPath', '');
      await chatWrote('setup.sh', 'echo ls > notes.txt\n');
      expect(await decided('bash setup.sh')).toMatchObject({ verdict: 'ask' });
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

  it('still asks for a force-push the scan finds in a partially inspected script', async () => {
    await chatWrote('setup.sh', 'bash "$TOOL"\ngit push --force origin main\n');
    expect(await decided('bash setup.sh')).toMatchObject({
      verdict: 'ask',
      codes: expect.arrayContaining([UNCHECKED, 'force-push']),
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
      expect(await decided('node made.js')).toMatchObject({
        verdict: 'allow',
        codes: expect.arrayContaining([UNCHECKED]),
      });
    });

    it.each([
      ['after', ['git restore .husky', 'bash setup.sh']],
      ['before', ['bash setup.sh', 'git restore .husky']],
      ['before and after', ['bash setup.sh', 'git restore .husky', 'bash setup.sh']],
    ])('keeps the note of a hooks write when the contents restore the repository %s it', async (_, steps) => {
      await mkdir(join(root, '.husky'));
      await writeFile(join(root, '.husky', 'pre-push'), 'echo hi\n', { mode: 0o755 });
      commit();
      await chatWrote('setup.sh', 'git restore .\n');
      for (const step of steps) await approvedRun(step, true);
      expect(await decided('f() { git log; }; f')).toMatchObject({
        verdict: 'allow',
        codes: expect.arrayContaining([UNCHECKED]),
      });
    });

    it('adds no question for git when the contents only restore the repository', async () => {
      await writeFile(join(root, 'notes.txt'), 'x\n');
      commit();
      await chatWrote('setup.sh', 'git restore .\n');
      await approvedRun('bash setup.sh', true);
      expect(await decided('f() { git log; }; f')).toMatchObject({ verdict: 'allow' });
    });

    it('records nothing for a call that never ran', async () => {
      await chatWrote('setup.sh', 'echo 1 > made.js\n');
      await shellApproval('bash_execute', { command: 'bash setup.sh' }, context(true));
      await writeFile(join(root, 'made.js'), '1\n');
      expect(await decided('node made.js')).toMatchObject({ verdict: 'allow' });
    });
  });

  describe('code a script brings back from git', () => {
    it.each([
      ['git restore .', 'bash tools/run.sh'],
      ['git restore .', './tools/run.sh'],
      ['git checkout -- tools', 'bash tools/run.sh'],
      ['git checkout other -- .', 'bash tools/run.sh'],
      ['git checkout other -- tools/run.sh', './tools/run.sh'],
      ['git restore --source=other tools', 'bash tools/run.sh'],
      ['git restore .', 'git commit -m m'],
      ['git checkout other -- .husky', 'git commit -m m'],
      ['git restore --source=other .husky', 'git commit -m m'],
    ])('counts as written by the session: %j, then %j', async (body, command) => {
      await mkdir(join(root, 'tools'));
      await mkdir(join(root, '.husky'));
      await writeFile(join(root, 'tools', 'run.sh'), 'ls\n', { mode: 0o755 });
      await writeFile(join(root, '.husky', 'pre-commit'), 'ls\n', { mode: 0o755 });
      git(root, 'config', 'core.hooksPath', '.husky');
      commit();
      git(root, 'branch', 'other');
      expect((await decided(command)).codes).not.toContain('session-code-outside');
      await chatWrote('setup.sh', `${body}\n`);
      await approvedRun('bash setup.sh', false);
      expect((await decided(command)).codes).toContain('session-code-outside');
    });
  });

  describe('the key a chat answer is kept under', () => {
    const key = async (command = 'bash old.sh'): Promise<string> =>
      (await shellApproval('bash_execute', { command }, context(false))).key;
    const flood = async (): Promise<void> => {
      for (let index = 0; index <= 200; index++) {
        await recordSessionWrite({ sessionId } as ToolContext, join(root, `flood-${index}.txt`));
      }
    };

    beforeEach(async () => {
      await chatWrote('old.sh', 'ls\n');
      await writeFile(join(root, 'old.py'), 'print(1)\n');
      await flood();
    });

    it('stays the same for the same contents, whatever else the session writes', async () => {
      const before = await key();
      await chatWrote('notes.txt', 'x\n');
      expect(await key()).toBe(before);
    });

    it.each(['bash old.sh', 'python3 old.py'])('changes with contents rewritten unrecorded: %s', async command => {
      const before = await key(command);
      await writeFile(join(root, command.split(' ')[1]), 'pwd\n');
      expect(await key(command)).not.toBe(before);
    });

    it('changes with contents rewritten unrecorded while the script is still listed', async () => {
      await chatWrote('old.sh', 'ls\n');
      const before = await key();
      await writeFile(join(root, 'old.sh'), 'ls -a\n');
      expect(await key()).not.toBe(before);
    });

    it.each(['listed', 'forgotten'])('changes when another script restores other contents, while %s', async state => {
      commit();
      await writeFile(join(root, 'old.sh'), 'pwd\n');
      if (state === 'listed') await chatWrote('old.sh', 'pwd\n');
      await chatWrote('setup.sh', 'git restore old.sh\n');
      const before = await key();
      await approvedRun('bash setup.sh', false);
      git(root, 'restore', 'old.sh');
      expect(await key()).not.toBe(before);
    });

    it('changes with the next write for a run whose files cannot be listed', async () => {
      const before = await key('bash ol*.sh');
      expect(await key('bash ol*.sh')).toBe(before);
      await chatWrote('notes.txt', 'x\n');
      expect(await key('bash ol*.sh')).not.toBe(before);
    });

    it('changes when a script restores the folder from git, for a run whose files cannot be listed', async () => {
      commit();
      await chatWrote('setup.sh', 'git restore .\n');
      const before = await key('bash ol*.sh');
      await approvedRun('bash setup.sh', false);
      expect(await key('bash ol*.sh')).not.toBe(before);
    });

    it('changes when the script was rewritten and forgotten again, by typed writes', async () => {
      const before = await key();
      await chatWrote('old.sh', 'ls -a\n');
      await flood();
      expect(await key()).not.toBe(before);
    });

    it('changes when the writes that push it out come from the contents of a script', async () => {
      const before = await key();
      await chatWrote('old.sh', 'ls -a\n');
      await chatWrote('many.sh', Array.from({ length: 201 }, (_, index) => `echo 1 > out-${index}.txt\n`).join(''));
      await approvedRun('bash many.sh', true);
      expect(await key()).not.toBe(before);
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
      ['gh pr ${01} 5\n', 'bash setup.sh view'],
      ["eval 'gh pr $1 5'\n", 'bash setup.sh view'],
      ['f() { gh pr "$1" 5; }\nf "$1"\n', 'bash setup.sh view'],
    ])('uses the saved rule when argument expansion prevents a complete check: %j run by %j', async (body, command) => {
      await chatWrote('setup.sh', body);
      expect(await decided(command)).toMatchObject({ verdict: 'allow', codes: expect.arrayContaining([UNCHECKED]) });
    });

    it.each([
      ['ls\n', 'bash setup.sh notes.txt'],
      ["awk '{print $1}' notes.txt\n", 'bash setup.sh notes.txt'],
      ['gh pr "$1" 5\n', 'bash setup.sh'],
      ['gh pr "$1" 5\n', 'bash setup.sh > log.txt'],
      ['gh pr "$1" 5\n', 'bash setup.sh 2>&1'],
      ['gh pr "$1" 5\n', 'bash setup.sh > "log file.txt"'],
      ['f() { echo "$1"; }\nf a\n', 'bash setup.sh x'],
    ])('runs when there are none or the contents ignore them: %j run by %j', async (body, command) => {
      await chatWrote('setup.sh', body);
      expect(await decided(command)).toMatchObject({ verdict: 'allow' });
    });
  });

  it.skipIf(process.platform === 'win32')('does not read a named pipe before applying the saved rule', async () => {
    execFileSync('mkfifo', [join(root, 'setup.sh')]);
    await recordSessionWrite({ sessionId } as ToolContext, join(root, 'setup.sh'));
    expect(await decided('bash setup.sh')).toMatchObject({
      verdict: 'allow',
      codes: expect.arrayContaining([UNCHECKED]),
    });
  });
});
