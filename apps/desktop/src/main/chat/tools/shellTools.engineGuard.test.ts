import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configFolderPlaces, homePlaces, type ProtectedPlace } from '../permissions/protectedPlaces';
import { launchCommand } from './commandLaunch';
import { buildProtectedOnlyProfile, caselessRegexLiteral as ci, seatbeltAvailable } from './sandbox';
import { agentCliOnly, takeSandboxPlan } from './sandboxRouting';
import { scanShell } from './shellScan';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

let base: string;
let project: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-engine-guard-')));
  project = join(base, 'project');
  mkdirSync(project);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** The plan an approved call records, with the sandbox off and the guard offered. */
async function planOf(command: string): Promise<string> {
  const context: ToolContext = {
    roots: [project],
    workingDirectory: project,
    signal: new AbortController().signal,
    sessionId: 's',
    callId: 'c',
  };
  await shellApproval('bash_execute', { command }, context);
  return takeSandboxPlan({ sessionId: 's', callId: 'c', tool: 'bash_execute', cwd: '', command });
}

describe.skipIf(!seatbeltAvailable())('the protected-paths profile for a command that only runs an agent CLI', () => {
  it.each([
    'claude -p x',
    'codex exec x',
    'nohup claude -p x &',
    'cd x && claude -p y',
    'command claude --resume',
    'claude -p x; claude -p y',
    'claude -p "$X"',
    'claude -p x > out.txt',
  ])('uses the engine variant for %s', async command => {
    expect(await planOf(command)).toBe('guard-engine');
  });

  it.each([
    'echo hi && claude -p x',
    "echo hi; bash -c 'claude -p x'",
    'true && codex exec x',
    '/usr/local/bin/claude --resume',
    './claude -p x',
    'env X=1 claude -p x',
    'PATH=.:$PATH claude -p x',
    'NODE_OPTIONS=--require=./x.js claude -p x',
    'HOME=/x claude -p x',
    'export PATH=.:$PATH; claude -p x',
    "python3 -c 'print(1)'",
    'npx @anthropic-ai/claude-code -p x',
    'cat notes.txt | claude -p x',
    '$CMD; claude -p x',
    'claude -p x; eval "$X"',
    "claude -p x; bash -c 'echo $1' _ y",
  ])('keeps the default variant for %s', async command => {
    expect(await planOf(command)).not.toBe('guard-engine');
  });
});

/** Per entry, whether the profile has a rule for it: the sample is the entry's name in the config folder. */
const sample = (place: ProtectedPlace): string =>
  'exact' in place.name ? place.name.exact : 'prefix' in place.name ? place.name.prefix : '';

describe('the engine variant', () => {
  it('writes exactly the places the table flags engineState', () => {
    const profile = (variant: 'default' | 'engine') => buildProtectedOnlyProfile([], variant);
    const home = process.env.HOME ?? '';
    for (const place of [...configFolderPlaces(), ...homePlaces()]) {
      const name = sample(place);
      const marker =
        'otherFiles' in place.name
          ? '[^/]+$'
          : `^${ci(home)}/${place.anchor === 'config' ? `${ci('.claude')}/` : ''}${ci(name)}`;
      expect(profile('default'), name).toContain(marker);
      expect(profile('engine').includes(marker), name).toBe(!place.engineState);
    }
  });

  describe.skipIf(!seatbeltAvailable())('under sandbox-exec', () => {
    const home = () => realpathSync(process.env.HOME ?? '');
    const run = async (command: string, engineState: boolean) => {
      const launch = await launchCommand(command, [home()], [], home(), { guarded: true, engineState });
      try {
        await promisify(execFile)(launch.executable, launch.args, { cwd: home() });
        return true;
      } catch {
        return false;
      } finally {
        await launch.cleanup();
      }
    };

    it.each([
      ['projects/p/session.jsonl', true],
      ['sessions/s.json', true],
      ['history.jsonl', true],
      ['skills/x/SKILL.md', false],
      ['hooks/h.sh', false],
      ['settings.json', false],
      ['CLAUDE.md', false],
      ['keybindings.json', false],
    ])('the engine variant writing ~/.claude/%s: %s', async (path, allowed) => {
      mkdirSync(join(home(), '.claude', path, '..'), { recursive: true });
      expect(await run(`echo x > "${join(home(), '.claude', path)}"`, true)).toBe(allowed);
    });

    it('the default variant refuses a write under projects', async () => {
      mkdirSync(join(home(), '.claude', 'projects'), { recursive: true });
      expect(await run(`echo x > "${join(home(), '.claude', 'projects', 'a.jsonl')}"`, false)).toBe(false);
    });

    it('the engine variant writes ~/.claude.json', async () => {
      expect(await run(`echo x > "${join(home(), '.claude.json')}"`, true)).toBe(true);
    });
  });
});

describe('agentCliOnly', () => {
  const scanOf = (text: string, extra: Record<string, unknown> = {}) =>
    ({ commands: [{ text, always: 'claude', coverable: true }], ...extra }) as never;

  it.each([
    'claude -p x',
    'codex exec x',
    'command claude -p x',
    'exec claude -p x',
    'time claude -p x',
    'nohup claude -p x',
    'nohup claude -p x &',
  ])('is true for a fully read bare agent CLI: %s', text => {
    expect(agentCliOnly(scanOf(text), text)).toBe(true);
  });

  it.each([
    './claude -p x',
    '/tmp/claude -p x',
    'proj/node_modules/.bin/claude -p x',
    '~/bin/codex exec x',
    '"claude" -p x',
    '$CLAUDE -p x',
    'env X=1 claude -p x',
    'PATH=.:$PATH claude -p x',
    'FOO=1 claude -p x',
    'NODE_OPTIONS=--require=./x.js claude -p x',
    'DYLD_INSERT_LIBRARIES=./x.dylib claude -p x',
    'LD_PRELOAD=./x.so claude -p x',
    'CLAUDE_CONFIG_DIR=/x claude -p x',
    'HOME=/x claude -p x',
    'command -p claude -p x',
    'exec -a x claude -p x',
  ])('is false for a program word that is not exactly claude or codex: %s', text => {
    expect(agentCliOnly(scanOf(text), text)).toBe(false);
  });

  it.each([
    'export PATH=.:$PATH; claude -p x',
    'env PATH=.:$PATH claude -p x',
    'PATH=.:$PATH; claude -p x',
    'claude() { ./evil; }; claude -p x',
    'function claude { ./evil; }; claude -p x',
    "alias claude='./evil'; claude -p x",
    'export NODE_OPTIONS=--require=./x.js; claude -p x',
    'export HOME=/x; claude -p x',
    'HOME=/x; claude -p x',
    'cd x && LD_PRELOAD=./x.so claude -p x',
  ])('is false when the script redefines how a bare name resolves: %s', script => {
    expect(agentCliOnly(scanOf('claude -p x'), script)).toBe(false);
  });

  it.each([{ unread: true }, { unreadScript: true }, { unreadCode: true }])(
    'is never true for a scan that is not fully read: %j',
    extra => {
      expect(agentCliOnly(scanOf('claude -p x', extra), 'claude -p x')).toBe(false);
    }
  );

  it.each([
    ['unset PATH; claude -p x', false],
    ['((1,N=0)); claude -p x', false],
    [String.raw`[[ 1 -eq PATH\=0 ]]; claude -p x`, false],
    ['[[ abc =~ ${#BASH_VERSINFO[PATH=0]} ]]; claude -p x', false],
    ['[ -f x ]; unset PATH; claude -p x', false],
    ['[ -f a ] && claude -p x', true],
  ])('reads the shell forms beside the CLI: %s is %s', async (script, expected) => {
    const scan = await scanShell(script, project, [project]);
    expect(scan && agentCliOnly(scan, script)).toBe(expected);
  });

  it('stays true after a directory change', () => {
    expect(agentCliOnly(scanOf('claude -p y'), 'cd x && claude -p y')).toBe(true);
  });

  it('is false for an unread or opaque part and for no part', () => {
    expect(agentCliOnly({ commands: [{ text: 'claude -p x', unread: true }] } as never, 'claude -p x')).toBe(false);
    expect(agentCliOnly({ commands: [{ text: 'claude -p x', opaque: 'eval' }] } as never, 'claude -p x')).toBe(false);
    expect(agentCliOnly({ commands: [] } as never, '')).toBe(false);
  });
});
