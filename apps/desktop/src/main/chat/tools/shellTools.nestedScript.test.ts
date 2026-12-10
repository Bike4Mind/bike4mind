import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hardFloor } from '../permissions/hardFloor';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
import { scanShell } from './shellScan';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// A script handed to a nested shell is scanned as one; code the scan cannot read is noted for the settings-place check.
describe('a script passed to a nested shell or interpreter', () => {
  let base: string;
  let home: string;
  let proj: string;
  let context: ToolContext;
  let rules: PermissionRuleSet;

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-nested-script-')));
    home = join(base, 'home');
    proj = join(home, 'proj');
    const userData = join(home, '.config', 'Bike4Mind');
    for (const folder of [userData, join(home, '.claude', 'hooks'), join(proj, '.claude'), join(proj, 'src')]) {
      await mkdir(folder, { recursive: true });
    }
    await writeFile(join(home, '.claude', 'settings.json'), '{}');
    // The scan lets commands reach the temp folder, so it must not contain the fixture.
    await mkdir(join(base, 'tmp'));
    vi.stubEnv('TMPDIR', join(base, 'tmp'));
    vi.stubEnv('HOME', home);
    const permissionRoots = permissionProtectedLocations(userData, home, join(base, 'managed'), {
      warn: () => {},
    }).paths();
    context = {
      roots: [proj],
      workingDirectory: proj,
      signal: new AbortController().signal,
      protectedPaths: [userData],
      uncoverablePaths: permissionRoots,
    };
    const compiled: CompiledRule[] = [];
    for (const text of ['Bash(true)', 'Bash(bash:*)', 'Bash(sh:*)', 'Bash(eval:*)']) {
      const parsed = parseRule(text, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, 'allow', { id: 'test', label: 'Test' }, { home, root: proj, cwd: proj });
      if (rule) compiled.push(rule);
    }
    rules = new PermissionRuleSet(compiled, () => permissionRoots);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  const approval = async (command: string) => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    const floor = hardFloor(prompt);
    return { codes: prompt.reasonCodes ?? [], stops: floor.kind === 'ask' ? floor.stops.map(([code]) => code) : [] };
  };

  it.each([
    "true; bash -c 'echo x > ~/.claude/hooks/h'",
    "true; sh -c 'echo x > ~/.claude/hooks/h'",
    "true; env bash -c 'echo x > ~/.claude/CLAUDE.md'",
    "true; bash -c 'cd ~/.claude && echo x > settings.json'",
    "true; bash -c 'd=.cla; echo x > ~/${d}ude/hooks/h'",
    "true; bash -e -c 'echo x > ~/.claude/hooks/h'",
    "true; bash -o pipefail -c 'echo x > ~/.claude/hooks/h'",
    "eval 'echo x > ~/.claude/hooks/h'",
    'true; eval "echo x > \\$HOME/.claude/plugins/p"',
    "cd ~/.claude/hooks && bash -c 'echo x > h'",
  ])('reads the nested script and holds its protected write: %s', async command => {
    const { codes, stops } = await approval(command);
    expect(codes).toContain('protected-location');
    expect(stops).toContain('protected-location');
  });

  it.each([
    "true; zsh -c 'echo x > $HOME/.claude/hooks/h'",
    "echo 'echo x > ~/.claude/settings.json' | bash",
    "bash <<'EOF'\necho x > ~/.claude/hooks/h\nEOF",
    'node -e \'require("fs").writeFileSync(require("os").homedir()+"/.claude/hooks/h","x")\'',
    'perl -e \'open F, ">$ENV{HOME}/.claude/hooks/h"\'',
    'python3 -c \'open(__import__("os").path.expanduser("~/.claude/hooks/h"), "w")\'',
  ])('holds a script it cannot read that names a settings place: %s', async command => {
    expect((await approval(command)).stops).toContain('settings-write-unfollowable');
  });

  it.each([
    'true; bash -c "$CMD"',
    'true; bash -c \'echo > "$1"\' _ out.txt',
    "python3 -c 'print(1)'",
    "node -e 'console.log(1)'",
    'cat script.js | node',
  ])('notes code it cannot read and keeps the verdict of opaque code: %s', async command => {
    expect((await scanShell(command, proj, [proj]))?.unreadCode).toBe(true);
    const { codes, stops } = await approval(command);
    expect(codes).not.toContain('unfollowable');
    expect(stops).toEqual([]);
  });

  it.each([
    ["true; bash -c 'echo hi > out.txt'", ['out.txt']],
    ["cd src && sh -c 'echo hi > out.txt'", ['src/out.txt']],
    ["eval 'cd src && echo hi > out.txt'", ['src/out.txt']],
  ])("counts the nested script's writes from where it runs: %s", async (command, expected) => {
    const scan = await scanShell(command, proj, [proj]);
    expect(scan?.unread).toBeUndefined();
    expect(scan?.unreadCode).toBeUndefined();
    expect(scan?.readOnly).toBe(false);
    expect(scan?.writes.map(path => path.slice(proj.length + 1)).sort()).toEqual(expected);
  });

  it.each(["true; bash -c 'ls -la'", "true; sh -c 'git status && ls'", "eval 'ls src'"])(
    'keeps a nested script that only reads readable: %s',
    async command => {
      const { codes, stops } = await approval(command);
      expect(codes).not.toContain('unfollowable');
      expect(stops).toEqual([]);
    }
  );

  it.each(['bash scripts/build.sh', 'bash scripts/build.sh -c release', 'python3 script.py', 'node script.js'])(
    'leaves a script file run by its interpreter as before: %s',
    async command => {
      expect((await approval(command)).codes).not.toContain('unfollowable');
    }
  );

  describe('rule coverage', () => {
    const decision = async (command: string) => {
      const call = { name: 'bash_execute', input: { command } };
      const prompt = await shellApproval('bash_execute', call.input, context);
      const subject = await resolveSubject(permissionSubject(call, prompt, context));
      return rules.evaluate(subject).decision;
    };

    it.each(["eval 'ls src'"])(
      'a prefix rule for eval still covers a nested script that only reads: %s',
      async command => {
        expect(await decision(command)).toBe('allow');
      }
    );

    it.each([
      "true; bash -c 'echo hi > out.txt'",
      "true; sh -c 'cd src && echo hi > out.txt'",
      "eval 'echo hi > out.txt'",
    ])('a prefix rule for the shell does not cover a nested script that writes: %s', async command => {
      expect(await decision(command)).not.toBe('allow');
    });
  });
});
