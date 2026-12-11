import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { hardFloor } from '../permissions/hardFloor';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

// A command with arguments written after a redirect asks each time, in every mode.
describe('a word continued across lines in the settings-place check', () => {
  let base: string;
  let home: string;
  let proj: string;
  let context: ToolContext;
  let permissionRoots: readonly string[];

  beforeAll(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-continued-word-')));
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
    }).paths();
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

  const judge = async (command: string) => {
    const prompt = await shellApproval('bash_execute', { command }, context);
    const floor = hardFloor(prompt);
    return {
      codes: prompt.reasonCodes ?? [],
      auto: prompt.askInAuto === true,
      full: prompt.askInFull === true,
      floor: floor.kind,
      stops: floor.kind === 'ask' ? floor.stops.map(([code]) => code) : [],
    };
  };

  it.each([
    ['Bash(cp:*)', 'cp x ~/.cla\\\nude/settings.json'],
    ['Bash(echo:*)', 'echo x > ~/.cla\\\nude/hooks/h'],
    ['Bash(tee:*)', 'tee .cla\\\nude/settings.local.json'],
    ['Bash(cp:*)', 'cp x ~/.cla\\\r\nude/settings.json'],
  ])(
    'reads a joined word naming a settings place as one, asking in every mode; %s does not cover %j',
    async (rule, command) => {
      const result = await judge(command);
      expect(result.codes).toContain('settings-write-unfollowable');
      expect(result).toMatchObject({ auto: true, full: true, floor: 'ask' });
      expect(result.stops).toContain('settings-write-unfollowable');
      expect(await decision(ruleSet([[rule, 'allow']]), command)).not.toBe('allow');
    }
  );

  it('reads a line continued between words as one line', async () => {
    expect(await judge('cp a \\\n b')).toEqual({ codes: [], auto: false, full: false, floor: 'clear', stops: [] });
    expect(await decision(ruleSet([['Bash(cp:*)', 'allow']]), 'cp a \\\n b')).toBe('allow');
  });

  it.each(['cp x ~/fo\\\no/bar', 'cat ~/.cla\\\nude/settings.json'])(
    'leaves a joined word that writes no settings place asking as an unread command: %j',
    async command => {
      expect(await judge(command)).toEqual({
        codes: ['unfollowable'],
        auto: true,
        full: true,
        floor: 'clear',
        stops: [],
      });
    }
  );
});
