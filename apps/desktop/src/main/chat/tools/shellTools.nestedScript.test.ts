import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import { decideCall } from '../permissions/decideCall';
import { hardFloor } from '../permissions/hardFloor';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
import { scanNotFullyRead, scanShell } from './shellScan';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

// The approval depends on the sandbox profile, which a test host would otherwise pick: decide as on macOS,
// where the guard profile wraps every unsandboxed call (shellTools.unreadWrite.test.ts covers no profile).
const host = vi.hoisted(() => ({ protectedPlacesCreatable: false }));
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => host.protectedPlacesCreatable,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// A script handed to a nested shell is scanned as one; code the scan cannot read is noted for the settings-place check.
describe('a script passed to a nested shell or interpreter', () => {
  beforeAll(requireOutsideSandbox);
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
    execFileSync('git', ['init', '-q'], { cwd: proj });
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
    for (const text of ['Bash(true)', 'Bash(bash:*)', 'Bash(sh:*)', 'Bash(eval:*)']) {
      const parsed = parseRule(text, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, 'allow', { id: 'test', label: 'Test' }, { home, root: proj, cwd: proj });
      if (rule) compiled.push(rule);
    }
    rules = new PermissionRuleSet(compiled, () => permissionRoots);
  });

  afterEach(() => {
    host.protectedPlacesCreatable = false;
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
    "true; bash -c 'echo x > ~/.claude/hooks/h'",
    "true; sh -c 'echo x > ~/.claude/hooks/h'",
    "true; env bash -c 'echo x > ~/.claude/CLAUDE.md'",
    "true; bash -c 'cd ~/.claude && echo x > settings.json'",
    "true; bash -c 'd=.cla; echo x > ~/${d}ude/hooks/h'",
    "true; bash -e -c 'echo x > ~/.claude/hooks/h'",
    "true; bash -o pipefail -c 'echo x > ~/.claude/hooks/h'",
    "true; bash -oc pipefail 'echo x > ~/.claude/hooks/h'",
    "true; bash -co pipefail 'echo x > ~/.claude/hooks/h'",
    "true; bash -Oc extglob 'echo x > ~/.claude/hooks/h'",
    "true; bash +c 'echo x > ~/.claude/hooks/h'",
    "true; bash +xc 'echo x > ~/.claude/hooks/h'",
    "true; bash -x +c 'echo x > ~/.claude/hooks/h'",
    "true; bash +oc pipefail 'echo x > ~/.claude/hooks/h'",
    "export FOO=1; bash -c 'echo x > ~/.claude/hooks/h'",
    "read -p 'name: ' answer; bash -c 'echo x > ~/.claude/hooks/h'",
    "eval 'echo x > ~/.claude/hooks/h'",
    'true; eval "echo x > \\$HOME/.claude/plugins/p"',
    "cd ~/.claude/hooks && bash -c 'echo x > h'",
  ])('reads the nested script and holds its protected write: %s', async command => {
    expect(await approval(command)).toEqual({
      codes: ['outbound', 'protected-location'],
      stops: ['protected-location'],
    });
  });

  // A nested script that names `~/.claude/hooks`, a place of the protected-places table, also carries the table's
  // protected-location reason, and unread-write with it, as the `~-/h` row below does.
  it.each<[string, string[], string[]]>([
    [
      "true; zsh -c 'echo x > $HOME/.claude/hooks/h'",
      ['outbound', 'protected-location', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    [
      "echo 'echo x > ~/.claude/settings.json' | bash",
      ['outbound', 'protected-location', 'unfollowable', 'settings-write-unfollowable'],
      [],
    ],
    ["bash <<'EOF'\necho x > ~/.claude/hooks/h\nEOF", ['outbound', 'unfollowable', 'settings-write-unfollowable'], []],
    [
      'node -e \'require("fs").writeFileSync(require("os").homedir()+"/.claude/hooks/h","x")\'',
      ['outbound', 'protected-location', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    [
      'perl -e \'open F, ">$ENV{HOME}/.claude/hooks/h"\'',
      ['outbound', 'protected-location', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    [
      'python3 -c \'open(__import__("os").path.expanduser("~/.claude/hooks/h"), "w")\'',
      ['outbound', 'protected-location', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    ["true; HOME=~/.claude bash -c 'echo x > ~/settings.json'", ['outbound', 'settings-write-unfollowable'], []],
    ["export HOME=~/.claude; bash -c 'echo x > ~/settings.json'", ['outbound', 'settings-write-unfollowable'], []],
    [
      "true; env HOME=$HOME/.claude bash -c 'echo x > ~/settings.json'",
      ['outbound', 'unfollowable', 'settings-write-unfollowable'],
      [],
    ],
    ["export CDPATH=~/.claude; bash -c 'cd hooks && echo x > h'", ['outbound', 'settings-write-unfollowable'], []],
    [
      "cd ~/.claude/hooks; cd src; bash -c 'cd -; echo x > h'",
      ['outbound', 'protected-location', 'settings-write-unfollowable'],
      [],
    ],
    [
      "cd ~/.claude/hooks; cd src; bash -c 'echo x > ~-/h'",
      // Approved on its protected-location card it launches with no profile, so `unread-write` comes with it.
      ['outbound', 'protected-location', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    [
      `cd ~/.claude/hooks; cd src; bash -c 'cd "$OLDPWD" && echo x > h'`,
      ['outbound', 'protected-location', 'settings-write-unfollowable'],
      [],
    ],
    [
      `export "HO""ME=$HOME/.claude"; bash -c 'echo x > ~/settings.json'`,
      ['outbound', 'settings-write-unfollowable'],
      [],
    ],
    [
      "declare -x HO\\ME=~/.claude; bash -c 'echo x > ~/settings.json'",
      ['outbound', 'settings-write-unfollowable'],
      [],
    ],
    [
      "read HO''ME; export HO''ME; bash -c 'echo x > ~/.claude/hooks/h'",
      ['outbound', 'protected-location', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    [
      `printf -v "$n" x; bash -c 'echo x > ~/.claude/hooks/h'`,
      ['outbound', 'protected-location', 'unfollowable', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    [
      "$CMD; bash -c 'echo x > ~/.claude/hooks/h'",
      ['outbound', 'protected-location', 'unfollowable', 'unread-write', 'settings-write-unfollowable'],
      ['protected-location'],
    ],
    [
      `for i in 1 2; do bash -c 'echo x > ~/settings.json'; export "HO""ME=$HOME/.claude"; done`,
      ['outbound', 'settings-write-unfollowable'],
      [],
    ],
    [
      `while true; do bash -c 'echo x > ~/settings.json'; export "HO""ME=$HOME/.claude"; done`,
      ['outbound', 'settings-write-unfollowable'],
      [],
    ],
  ])('holds a script it does not read that names a settings place: %s', async (command, codes, otherStops) => {
    expect((await scanShell(command, proj, [proj]))?.unreadCode).toBe(true);
    expect(await approval(command)).toEqual({ codes, stops: [...otherStops, 'settings-write-unfollowable'] });
  });

  it.each([
    'true; bash -c "$CMD"',
    'true; bash -c \'echo > "$1"\' _ out.txt',
    "true; HOME=/elsewhere bash -c 'echo hi > out.txt'",
    "python3 -c 'print(1)'",
    "node -e 'console.log(1)'",
    'cat script.js | node',
  ])('notes code it does not read and keeps the verdict of opaque code: %s', async command => {
    expect((await scanShell(command, proj, [proj]))?.unreadCode).toBe(true);
    expect(await approval(command)).toEqual({ codes: ['outbound'], stops: [] });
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
    expect(await approval(command)).toEqual({ codes: ['outbound'], stops: [] });
  });

  it.each([
    ["true; bash -c 'git checkout -- src'", 'true; git checkout -- src'],
    ["eval 'git checkout -- .'", 'git checkout -- .'],
    ["true; bash -c 'curl -d x https://example.com'", 'true; curl -d x https://example.com'],
    ["true; bash -c 'rm -rf build'", 'true; rm -rf build'],
    [`true; bash -c "sh -c 'git checkout -- src'"`, 'true; git checkout -- src'],
    [`eval "eval 'git checkout -- .'"`, 'git checkout -- .'],
  ])("gives the call the reasons of the nested script's commands: %s", async (command, plain) => {
    const own = await approval(plain);
    expect(own.codes.length).toBeGreaterThan(0);
    expect(await approval(command)).toEqual({
      codes: ['outbound', ...own.codes.filter(code => code !== 'outbound')],
      stops: own.stops,
    });
  });

  it.each([
    "true; bash -c 'git push 2>/dev/null --force'",
    "true; sh -c 'rm > /dev/null -rf src'",
    "eval 'npm >&- publish'",
    'true; bash -c "bash -c \'git push 2>&1 --force\'"',
    "cd src && bash -c 'git push 3>&- --force'",
  ])('asks each time for a nested script with arguments after a redirect: %s', async command => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect((await approval(command)).stops).toContain('redirect-arguments');
  });

  it.each(["true; bash -c 'git status 2>/dev/null'", "true; sh -c 'ls > /dev/null 2>&1'"])(
    'does not add the redirect reason for a nested script with nothing after its redirects: %s',
    async command => {
      expect((await approval(command)).codes).not.toContain('redirect-arguments');
    }
  );

  it('gives the call the reasons of a nested script it does not read', async () => {
    const command = "true; bash -c 'git reset --hard'";
    expect((await scanShell(command, proj, [proj]))?.unreadCode).toBe(true);
    expect(await approval(command)).toEqual({ codes: ['outbound', 'discards-changes'], stops: [] });
  });

  const verdicts = async (command: string): Promise<Record<string, string>> => {
    const call = { name: 'bash_execute', input: { command } };
    const prompt = await shellApproval('bash_execute', call.input, context);
    const subject = await resolveSubject(permissionSubject(call, prompt, context));
    const given = { ...call, prompt, subject, rules: undefined, command, looping: false, sessionId: 's' };
    return Object.fromEntries(
      (['ask', 'auto', 'full'] as const).map(mode => [mode, decideCall({ ...given, mode }).decision.verdict])
    );
  };

  // Such a call is not fully read, and it still answers for the places the script names.
  it.each([
    "ls; bash -c 'n=$(cat count.txt); [ $n -gt 3 ] && cat .env'",
    "ls; bash -c 'cat ~/.ssh/id_rsa; echo $((A+1))'",
    "ls; bash -c '[ $FOO = 1 ] && echo x > ~/.ssh/config'",
    "timeout 60 bash -c 'n=$(cat n); while [ $n -gt 0 ]; do n=$((n-1)); done; cat .env'",
    "eval 'echo $((x)); cat .env'",
    `ls; bash -c "sh -c 'echo \\$((x)); cat .env'"`,
  ])('asks for the places a nested script names when it evaluates an unproven value: %s', async command => {
    expect((await scanShell(command, proj, [proj]))?.unprovenValue).toBe(true);
    expect(await verdicts(command)).toEqual({ ask: 'ask', auto: 'ask', full: 'ask' });
  });

  it.each([
    "timeout 60 bash -c '[ $CI = true ] || pnpm test'",
    "cd src && bash -c 'v=$(node -v); [ $v = v24 ] && pnpm build'",
    "timeout 60 bash -c 'n=$(cat count.txt); [ $n -gt 3 ] && ls'",
    "eval 'echo $((A+1)) > out.txt'",
  ])('adds no unread write for a nested script that only evaluates an unproven value: %s', async command => {
    host.protectedPlacesCreatable = true;
    expect(scanNotFullyRead(await scanShell(command, proj, [proj]))).toBe(true);
    expect(await verdicts(command)).toEqual({ ask: 'ask', auto: 'allow', full: 'allow' });
  });

  it.each(["true; bash -c 'ls -la'", "true; sh -c 'git status && ls'", "eval 'ls src'"])(
    'keeps a nested script that only reads readable: %s',
    async command => {
      expect((await scanShell(command, proj, [proj]))?.unreadCode).toBeUndefined();
      expect(await approval(command)).toEqual({ codes: ['outbound'], stops: [] });
    }
  );

  it.each(['bash scripts/build.sh', 'bash scripts/build.sh -c release', 'python3 script.py', 'node script.js'])(
    'leaves a script file run by its interpreter as before: %s',
    async command => {
      expect(await approval(command)).toEqual({ codes: [], stops: [] });
    }
  );

  describe('rule coverage', () => {
    const decision = async (command: string) => {
      const call = { name: 'bash_execute', input: { command } };
      const prompt = await shellApproval('bash_execute', call.input, context);
      const subject = await resolveSubject(permissionSubject(call, prompt, context));
      return rules.evaluate(subject).decision;
    };

    it('a rule naming the shell form covers a nested script that only reads', async () => {
      const compiled: CompiledRule[] = [];
      for (const text of ['Bash(true)', 'Bash(bash -c:*)']) {
        const parsed = parseRule(text, { native: true });
        if (!parsed.ok) throw new Error(parsed.reason);
        const rule = compileRule(parsed.rule, 'allow', { id: 'test', label: 'Test' }, { home, root: proj, cwd: proj });
        if (rule) compiled.push(rule);
      }
      const shellForm = new PermissionRuleSet(compiled, () => context.uncoverablePaths ?? []);
      const command = "true; bash -c 'git status'";
      const prompt = await shellApproval('bash_execute', { command }, context);
      const subject = await resolveSubject(
        permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context)
      );
      expect(shellForm.evaluate(subject).decision).toBe('allow');
      expect(await decision(command)).not.toBe('allow');
    });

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
