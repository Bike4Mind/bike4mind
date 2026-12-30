import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { decideCall } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import { compileRule, parseRule, PermissionRuleSet, type CompiledRule } from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
import type { ProtectedRoot } from '../permissions/protectedPlaces';
import { scanShell } from './shellScan';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

const host = vi.hoisted(() => ({ sandboxAvailable: true, scan: 'finishes' as 'finishes' | 'times-out' | 'throws' }));
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => host.sandboxAvailable,
  protectedPlacesCreatable: () => false,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));
// A folder read slower than the deadline makes the timeout certain without a slow input.
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const realpath = (async (...args: Parameters<typeof actual.realpath>) => {
    if (host.scan === 'times-out') await new Promise(resolve => setTimeout(resolve, 20));
    return actual.realpath(...args);
  }) as typeof actual.realpath;
  return { ...actual, realpath, default: { ...actual, realpath } };
});
// The deadline is the scan's own argument, shortened.
vi.mock('./shellScan', async importOriginal => {
  const actual = await importOriginal<typeof import('./shellScan')>();
  return {
    ...actual,
    scanShell: async (...[command, cwd, roots, deadline, readOnlyRoots]: Parameters<typeof actual.scanShell>) => {
      if (host.scan === 'throws') throw new RangeError('Maximum call stack size exceeded');
      return actual.scanShell(command, cwd, roots, host.scan === 'times-out' ? 1 : deadline, readOnlyRoots);
    },
  };
});

type Profile = 'full' | 'guard' | 'none';
const PROFILES: readonly Profile[] = ['full', 'guard', 'none'];
const MODES: readonly ChatApprovalMode[] = ['ask', 'auto', 'full'];

/** A protected write, a credential read, a home startup write and a plain command. */
const COMMANDS = ['echo x > .claude/settings.json', 'cat ~/.ssh/id_rsa', 'echo x >> ~/.zshrc', 'echo hi'];

let base: string;
let project: string;
let home: string;
let userData: string;
let permissionRoots: readonly ProtectedRoot[];
beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-unfinished-scan-')));
  project = join(base, 'home', 'project');
  home = join(base, 'home');
  await mkdir(join(project, '.claude'), { recursive: true });
  await mkdir(join(home, '.ssh'), { recursive: true });
  await writeFile(join(home, '.ssh', 'id_rsa'), 'x\n');
  execFileSync('git', ['init', '-q', project]);
  vi.stubEnv('HOME', home);
  userData = join(home, '.config', 'Bike4Mind');
  await mkdir(userData, { recursive: true });
  permissionRoots = permissionProtectedLocations(userData, home, join(base, 'managed'), { warn: () => {} }).roots();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});
afterEach(() => {
  host.sandboxAvailable = true;
  host.scan = 'finishes';
});

const allowEverything = (): PermissionRuleSet => {
  const parsed = parseRule('Bash', { native: true });
  if (!parsed.ok) throw new Error(parsed.reason);
  const rule = compileRule(parsed.rule, 'allow', { id: 'test', label: 'Test' }, { home, root: project, cwd: project });
  return new PermissionRuleSet(rule ? [rule as CompiledRule] : [], () => []);
};

async function decided(command: string, profile: Profile, mode: ChatApprovalMode, saved = false) {
  host.sandboxAvailable = profile !== 'none';
  const context: ToolContext = {
    roots: [project],
    workingDirectory: project,
    signal: new AbortController().signal,
    sessionId: 's1',
    protectedPaths: [userData],
    uncoverablePaths: permissionRoots,
    ...(profile === 'full' ? { shellSandbox: true } : {}),
  };
  const prompt = await shellApproval('bash_execute', { command }, context);
  const subject = await resolveSubject(
    permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context)
  );
  const { decision } = decideCall({
    name: 'bash_execute',
    prompt,
    subject,
    rules: saved ? allowEverything() : undefined,
    command,
    mode,
    looping: false,
    sessionId: 's1',
  });
  return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [] };
}

describe.each(['times-out', 'throws'] as const)('a shell scan that %s', outcome => {
  it.each(PROFILES)('asks in every mode under the %s profile', async profile => {
    for (const command of COMMANDS) {
      for (const mode of MODES) {
        for (const saved of [false, true]) {
          host.scan = outcome;
          const { verdict, codes } = await decided(command, profile, mode, saved);
          expect({ command, mode, saved, verdict }).toEqual({ command, mode, saved, verdict: 'ask' });
          expect(codes).toContain('scan-unfinished');
        }
      }
    }
  });
});

it('rejects a scan past its deadline, apart from a script that does not parse', async () => {
  host.scan = 'times-out';
  await expect(scanShell('echo hi', project, [project])).rejects.toThrow('deadline');
  host.scan = 'finishes';
  await expect(scanShell('echo (', project, [project])).resolves.toBeNull();
});

describe('a scan that finishes', () => {
  it.each(PROFILES)('does not carry the unfinished reason under the %s profile', async profile => {
    for (const command of COMMANDS) {
      expect((await decided(command, profile, 'auto')).codes).not.toContain('scan-unfinished');
    }
  });

  it('keeps the outcome of a command that does not parse', async () => {
    expect((await decided('echo (', 'full', 'auto')).codes).not.toContain('scan-unfinished');
  });
});
