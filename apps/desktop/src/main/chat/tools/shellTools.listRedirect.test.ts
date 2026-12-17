import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import { hardFloor } from '../permissions/hardFloor';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
import { partAllowed } from './ApprovalGate';
import { scanShell } from './shellScan';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

// The approval depends on the sandbox profile, which a test host would otherwise pick: decide as on macOS,
// where the guard profile wraps every unsandboxed call (shellTools.unreadWrite.test.ts covers no profile).
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => false,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// A redirect tree-sitter hangs on a whole list, pipeline, group, subshell or loop is a write of the statement it feeds.
describe('a redirect on a command list', () => {
  beforeAll(requireOutsideSandbox);
  let base: string;
  let home: string;
  let proj: string;
  let context: ToolContext;
  let rules: PermissionRuleSet;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-list-redirect-')));
    home = join(base, 'home');
    proj = join(home, 'proj');
    const userData = join(home, '.config', 'Bike4Mind');
    for (const folder of [userData, join(home, '.claude', 'hooks'), join(proj, '.claude'), join(proj, 'src')]) {
      await mkdir(folder, { recursive: true });
    }
    await writeFile(join(home, '.claude', 'settings.json'), '{}');
    execFileSync('git', ['init', '-q', proj]);
    // The scan lets commands reach the temp folder, so it must not contain the fixture.
    await mkdir(join(base, 'tmp'));
    vi.stubEnv('TMPDIR', join(base, 'tmp'));
    vi.stubEnv('HOME', home);
    const permissionRoots = permissionProtectedLocations(userData, home, join(base, 'managed'), {
      warn: () => {},
    }).roots();
    context = {
      roots: [proj],
      workingDirectory: proj,
      signal: new AbortController().signal,
      protectedPaths: [userData],
      uncoverablePaths: permissionRoots,
    };
    const compiled: CompiledRule[] = [];
    for (const text of ['Bash(true)', 'Bash(git status)', 'Bash(cat)', 'Bash(ls)', 'Bash(sort)', 'Bash(echo x)']) {
      const parsed = parseRule(text, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, 'allow', { id: 'test', label: 'Test' }, { home, root: proj, cwd: proj });
      if (rule) compiled.push(rule);
    }
    rules = new PermissionRuleSet(compiled, () => permissionRoots);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (base) await rm(base, { recursive: true, force: true });
  });

  const approval = async (command: string) => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    const floor = hardFloor(prompt);
    return { codes: prompt.reasonCodes ?? [], stops: floor.kind === 'ask' ? floor.stops.map(([code]) => code) : [] };
  };

  it.each([
    'cd ~/.claude/hooks && echo x > h',
    'cd ~/.claude && echo x >> CLAUDE.md',
    'cd .claude && echo x > settings.local.json',
    'true && echo x > ~/.claude/hooks/h',
    'false || echo x > ~/.claude/hooks/h',
    'cd ~/.claude/hooks && echo a | cat > h',
    'echo a | cat > ~/.claude/hooks/h',
    'cd ~/.claude/hooks; { echo x; } > h',
    'cd ~/.claude/hooks && { echo a; echo b; } > h',
    '{ echo x; } > ~/.claude/hooks/h',
    'cd ~/.claude/hooks; ( echo x ) > h',
    'cd ~/.claude/hooks && for i in 1; do echo $i; done > h',
  ])('holds a protected write: %s', async command => {
    expect(await approval(command)).toEqual({ codes: ['protected-location'], stops: ['protected-location'] });
  });

  it('holds a redirect whose target the scan cannot resolve after an || list', async () => {
    // Approved on its protected-location card it launches with no profile, so `unread-write` comes with it.
    expect(await approval('cd ~/.claude/hooks || echo x > h')).toEqual({
      codes: ['protected-location', 'unfollowable', 'unread-write', 'settings-write-unfollowable'],
      stops: ['protected-location', 'settings-write-unfollowable'],
    });
  });

  it.each(['{ cd ~/.claude/hooks; echo x; } > h', '( cd ~/.claude/hooks ) && echo x > h'])(
    'does not hold a write the shell makes in the start folder: %s',
    async command => {
      expect((await approval(command)).stops).toEqual([]);
    }
  );

  it.each([
    ['cd src && echo x > out.txt', ['src/out.txt']],
    ['cd src && echo a | cat > out.txt', ['src/out.txt']],
    ['cd src; { echo x; } > out.txt', ['src/out.txt']],
    // A group's or subshell's redirect is opened before it runs, so its own cd does not move the target.
    ['{ cd src; echo x; } > out.txt', ['out.txt']],
    ['( cd src && echo x ) > out.txt', ['out.txt']],
    ['cd src && { cd ..; echo x; } > out.txt', ['src/out.txt']],
  ])('counts a write from where the receiving statement starts: %s', async (command, expected) => {
    const scan = await scanShell(command, proj, [proj]);
    expect(scan?.readOnly).toBe(false);
    expect(scan?.writes.map(path => path.slice(proj.length + 1)).sort()).toEqual(expected);
  });

  it('marks only the command the redirect feeds as writing, and names the redirect in its words', async () => {
    const scan = await scanShell('cd src && ls && echo x > out.txt', proj, [proj]);
    expect(scan?.commands.map(({ words, readOnly, coverable }) => [words, readOnly === true, coverable])).toEqual([
      ['ls', true, true],
      ['echo x > out.txt', false, false],
    ]);
  });

  describe('rule and chat allowance coverage', () => {
    const decision = async (command: string) => {
      const call = { name: 'bash_execute', input: { command } };
      const prompt = await shellApproval('bash_execute', call.input, context);
      const subject = await resolveSubject(permissionSubject(call, prompt, context));
      return rules.evaluate(subject).decision;
    };

    it.each([
      'true && git status > out.txt',
      'true && git status > .git/config',
      'git status | cat >> .git/hooks/pre-commit',
      'cd src && ls | sort > f',
      'true && echo x > out.txt',
      'echo x > out.txt',
    ])('an exact allow rule for each command does not cover the written redirect: %s', async command => {
      expect(await decision(command)).not.toBe('allow');
    });

    it.each(['true && git status', 'git status | cat', 'true && git status > /dev/null', 'ls | sort 2>&1'])(
      'an exact allow rule for each command still covers a list that writes no file: %s',
      async command => {
        expect(await decision(command)).toBe('allow');
      }
    );

    it.each(['true && git status > out.txt', 'git status | cat > out.txt'])(
      'a chat allowance for the read command does not cover its written redirect: %s',
      async command => {
        const prompt = await shellApproval('bash_execute', { command }, context);
        const patterns = [
          { pattern: 'git status *', askedOver: new Set<string>() },
          { pattern: 'cat *', askedOver: new Set<string>() },
        ];
        const parts = prompt.always?.commands ?? [];
        expect(parts.some(part => /> out\.txt$/.test(part.words ?? ''))).toBe(true);
        expect(parts.every(part => partAllowed(patterns, part))).toBe(false);
      }
    );
  });

  it.each(['cd src && ls > /dev/null', 'cd src && ls 2>&1', 'cd src && grep x < in.txt'])(
    'keeps a list read-only when its redirect writes no file: %s',
    async command => {
      expect((await scanShell(command, proj, [proj]))?.readOnly).toBe(true);
      expect(await approval(command)).toEqual({ codes: [], stops: [] });
    }
  );
});
