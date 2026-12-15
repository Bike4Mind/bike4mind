import { execFileSync } from 'node:child_process';
import type { ProtectedRoot } from '../permissions/protectedPlaces';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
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

// A shell that reads its script from standard input runs commands the scan does not read, so the call asks in every mode.
describe('a shell reading its script from standard input', () => {
  let base: string;
  let home: string;
  let proj: string;
  let context: ToolContext;
  let permissionRoots: readonly ProtectedRoot[];

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-shell-stdin-')));
    home = join(base, 'home');
    proj = join(home, 'proj');
    const userData = join(home, '.config', 'Bike4Mind');
    for (const folder of [userData, join(home, '.claude'), join(home, '.ssh'), join(proj, 'src')]) {
      await mkdir(folder, { recursive: true });
    }
    await writeFile(join(proj, '.env'), 'X=1');
    execFileSync('git', ['init', '-q'], { cwd: proj });
    await mkdir(join(base, 'tmp'));
    vi.stubEnv('TMPDIR', join(base, 'tmp'));
    vi.stubEnv('HOME', home);
    permissionRoots = permissionProtectedLocations(userData, home, join(base, 'managed'), {
      warn: () => {},
    }).roots();
    context = {
      roots: [proj],
      workingDirectory: proj,
      signal: new AbortController().signal,
      protectedPaths: [userData],
      uncoverablePaths: permissionRoots,
    };
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
  });

  const ruleSet = (texts: readonly [string, 'allow' | 'deny' | 'ask'][]): PermissionRuleSet => {
    const compiled: CompiledRule[] = [];
    for (const [text, kind] of texts) {
      const parsed = parseRule(text, { native: true });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, kind, { id: 'test', label: 'Test' }, { home, root: proj, cwd: proj });
      if (rule) compiled.push(rule);
    }
    return new PermissionRuleSet(compiled, () => permissionRoots);
  };

  const decision = async (rules: PermissionRuleSet, command: string) => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    const subject = await resolveSubject(
      permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context)
    );
    return rules.evaluate(subject).decision ?? null;
  };

  const asked = async (command: string) => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    return { codes: prompt.reasonCodes ?? [], auto: prompt.askInAuto === true, full: prompt.askInFull === true };
  };

  it.each([
    ['Bash(bash:*)', 'bash <<EOF\ngit push --force\nEOF'],
    ['Bash(sh:*)', 'sh -s <<EOF\ngit push --force\nEOF'],
    ['Bash(cat:*)', 'cat <<EOF | sh\ngit push --force\nEOF'],
    ['Bash(echo:*)', 'echo "git push --force" | bash'],
    ['Bash(bash:*)', 'bash <<< "git push --force"'],
    ['Bash(printf:*)', 'printf %s "rm -rf src" | dash'],
    ['Bash(bash:*)', 'bash < run.sh'],
    ['Bash(cat:*)', 'cat run.sh | bash -s -- a'],
    ['Bash(zsh:*)', 'zsh <<EOF\nls\nEOF'],
    ['Bash(env:*)', 'env bash <<EOF\ngit push --force\nEOF'],
    ['Bash(bash:*)', 'bash /dev/stdin <<EOF\ngit push --force\nEOF'],
    ['Bash(echo:*)', 'echo "git push --force" | bash /dev/stdin'],
    ['Bash(bash:*)', 'bash 0< run.sh'],
    ['Bash(exec:*)', 'exec 3<run.sh; bash <&3'],
    ['Bash(tcsh:*)', 'tcsh <<EOF\ngit push --force\nEOF'],
    ['Bash(csh:*)', 'csh <<EOF\ngit push --force\nEOF'],
    ['Bash(fish:*)', 'fish <<EOF\ngit push --force\nEOF'],
    ['Bash(bash-5.2:*)', 'bash-5.2 <<EOF\ngit push --force\nEOF'],
    ['Bash(echo:*)', 'echo "git push --force" | (bash)'],
    ['Bash(echo:*)', 'echo "git push --force" | { bash; }'],
    ['Bash(bash:*)', '( bash ) <<EOF\ngit push --force\nEOF'],
    ['Bash(bash:*)', '{ bash; } <<EOF\ngit push --force\nEOF'],
    ['Bash(g:*)', 'g() { bash; }; g <<EOF\ngit push --force\nEOF'],
    ['Bash(read:*)', 'while read l; do sh; done < run.sh'],
    ['Bash(bash:*)', '! bash < run.sh'],
    ['Bash(sh:*)', '! sh <<EOF\ngit push --force\nEOF'],
  ])('asks in every mode, and an allow rule %s does not cover %j', async (rule, command) => {
    const result = await asked(command);
    expect(result.codes).toContain('unfollowable');
    expect(result).toMatchObject({ auto: true, full: true });
    expect(await decision(ruleSet([[rule, 'allow']]), command)).not.toBe('allow');
  });

  it.each([
    ['bash', { codes: [], auto: false, full: false }],
    ['bash run.sh', { codes: [], auto: false, full: false }],
    ['bash run.sh < data.txt', { codes: [], auto: false, full: false }],
    ['! bash run.sh < data.txt', { codes: [], auto: false, full: false }],
    ['python3 <<EOF\nprint(1)\nEOF', { codes: ['outbound'], auto: false, full: false }],
  ] as const)(
    'leaves a shell given no script on its input, and other interpreters, as they were: %j',
    async (command, expected) => {
      expect(await asked(command)).toEqual(expected);
    }
  );

  it('reads a shell with only another descriptor redirected as a bare shell, since only descriptor 0 feeds its script', async () => {
    expect(await asked('bash 2< data.txt')).toEqual(await asked('bash'));
  });
});
