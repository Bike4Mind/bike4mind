import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { OUTSIDE_SANDBOX_RULE } from '@shared/permissions';
import { decideCall } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import {
  compileRule,
  DESKTOP_USER_SOURCE_ID,
  parseRule,
  PermissionRuleSet,
  type CompiledRule,
} from '../permissions/rules';
import { permissionSubject } from '../permissions/subject';
import { permissionProtectedLocations } from '../protectedLocations';
import type { ProtectedRoot } from '../permissions/protectedPlaces';
import { recordSessionWrite } from './sessionScripts';
import { scanShell } from './shellScan';
import { mkdtempOutsideTemp } from '../../../../vitest.tempRoot';
import { ApprovalGate } from './ApprovalGate';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

const host = vi.hoisted(() => ({
  sandboxAvailable: true,
  scan: 'finishes' as 'finishes' | 'times-out' | 'throws',
  /** Which scans the outcome above applies to: all of them, a script's contents, or the linked-folder rescan. */
  only: 'all' as 'all' | 'contents' | 'linked',
  computedCheckThrows: false,
}));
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
vi.mock('./sessionScripts', async importOriginal => {
  const actual = await importOriginal<typeof import('./sessionScripts')>();
  return {
    ...actual,
    runsComputedCode: async (script: string) => {
      if (host.computedCheckThrows) throw new RangeError('Maximum call stack size exceeded');
      return actual.runsComputedCode(script);
    },
  };
});
// The deadline is the scan's own argument, shortened.
vi.mock('./shellScan', async importOriginal => {
  const actual = await importOriginal<typeof import('./shellScan')>();
  return {
    ...actual,
    scanShell: async (...[command, cwd, roots, deadline, readOnlyRoots]: Parameters<typeof actual.scanShell>) => {
      const hit =
        host.only === 'all' ||
        (host.only === 'contents' && command.includes('# contents')) ||
        (host.only === 'linked' && (readOnlyRoots?.length ?? 0) > 0);
      const outcome = hit ? host.scan : 'finishes';
      if (outcome === 'throws') throw new RangeError('Maximum call stack size exceeded');
      return actual.scanShell(command, cwd, roots, outcome === 'times-out' ? 1 : deadline, readOnlyRoots);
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
  host.only = 'all';
  host.computedCheckThrows = false;
});

/** An allow rule the user saved in the app; the bare tool name allows everything. */
const allowRule = (text = 'Bash'): PermissionRuleSet => {
  const parsed = parseRule(text, { native: true });
  if (!parsed.ok) throw new Error(parsed.reason);
  const source = { id: DESKTOP_USER_SOURCE_ID, label: 'Test' };
  const rule = compileRule(parsed.rule, 'allow', source, { home, root: project, cwd: project });
  return new PermissionRuleSet(rule ? [rule as CompiledRule] : [], () => []);
};

type Held = {
  tool?: 'bash_execute' | 'bash_background';
  saved?: boolean | string;
  /** What the user typed to open the turn, in a chat tracking pull request 12. */
  typed?: string;
  gate?: ApprovalGate;
  looping?: boolean;
  linkedRoots?: string[];
};

async function decided(command: string, profile: Profile, mode: ChatApprovalMode, held: Held = {}) {
  host.sandboxAvailable = profile !== 'none';
  const tool = held.tool ?? 'bash_execute';
  const context: ToolContext = {
    roots: [project],
    workingDirectory: project,
    signal: new AbortController().signal,
    sessionId: 's1',
    protectedPaths: [userData],
    ...(held.linkedRoots ? { linkedRoots: held.linkedRoots } : {}),
    uncoverablePaths: permissionRoots,
    ...(profile === 'full' ? { shellSandbox: true } : {}),
  };
  const prompt = await shellApproval(tool, { command }, context);
  const subject = await resolveSubject(permissionSubject({ name: tool, input: { command } }, prompt, context));
  const { decision } = decideCall({
    name: tool,
    prompt,
    subject,
    rules: held.saved ? allowRule(held.saved === true ? undefined : held.saved) : undefined,
    gate: held.gate,
    command,
    mode,
    looping: held.looping ?? false,
    sessionId: 's1',
    ...(held.typed
      ? {
          turn: { messageId: 'm1', text: held.typed, at: new Date().toISOString() },
          place: { repo: 'acme/app', trackedPr: '12', ghPicksOrigin: true },
        }
      : {}),
  });
  return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [], prompt };
}

const CELLS = PROFILES.flatMap(profile => MODES.map(mode => ({ profile, mode })));

describe.each(['times-out', 'throws'] as const)('a shell scan that %s', outcome => {
  it.each(CELLS)('asks in $mode mode under the $profile profile', async ({ profile, mode }) => {
    for (const command of COMMANDS) {
      for (const saved of [false, true]) {
        host.scan = outcome;
        const { verdict, codes } = await decided(command, profile, mode, { saved });
        expect({ command, saved, verdict }).toEqual({ command, saved, verdict: 'ask' });
        expect(codes).toContain('scan-unfinished');
      }
    }
  });
});

describe.each(['times-out', 'throws'] as const)('a merge the user asked for and a scan that %s', outcome => {
  const cover: readonly [string, Held][] = [
    ['a typed instruction', { typed: 'merge #12' }],
    ['a saved rule naming the action', { saved: 'Bash(gh pr merge:*)' }],
  ];
  it.each(cover)('still asks with %s', async (_label, held) => {
    for (const mode of ['auto', 'full'] as const) {
      host.scan = 'finishes';
      expect((await decided('gh pr merge 12', 'none', mode, held)).verdict).toBe('allow');
      host.scan = outcome;
      const { verdict, codes } = await decided('gh pr merge 12', 'none', mode, held);
      expect(verdict).toBe('ask');
      expect(codes).toEqual(expect.arrayContaining(['scan-unfinished', 'pr-merge']));
    }
  });
});

it.each(PROFILES)('asks for a background command under the %s profile', async profile => {
  host.scan = 'throws';
  for (const mode of MODES) {
    const { verdict, codes, prompt } = await decided('echo hi', profile, mode, {
      tool: 'bash_background',
      saved: true,
    });
    expect(verdict).toBe('ask');
    expect(codes).toContain('scan-unfinished');
    expect(prompt.allowOnce).toBe(true);
  }
});

/** Answers the card for `prompt` with "Allow in this chat", remembered on the terms ChatService sets. */
async function allowInChat(gate: ApprovalGate, prompt: Awaited<ReturnType<typeof decided>>['prompt']) {
  await gate.request(
    's1',
    prompt.key,
    new AbortController().signal,
    approvalId => queueMicrotask(() => gate.resolve(approvalId, { decision: 'always' })),
    { tool: 'bash_execute', remember: () => !prompt.irreversible && !prompt.allowOnce }
  );
}

describe.each(['times-out', 'throws'] as const)('an "Allow in this chat" and a scan that %s', outcome => {
  it.each(PROFILES)('does not settle the ask under the %s profile', async profile => {
    const gate = new ApprovalGate();
    const earlier = await decided('echo hi', profile, 'ask', { gate });
    await allowInChat(gate, earlier.prompt);
    // The answer is standing: it settles the same command while the scan finishes.
    expect((await decided('echo hi', profile, 'ask', { gate })).verdict).toBe('allow');

    host.scan = outcome;
    for (const mode of MODES) {
      const first = await decided('echo hi', profile, mode, { gate });
      expect(first.verdict).toBe('ask');
      expect(first.prompt.allowOnce).toBe(true);
      expect(first.prompt.key).toBe(earlier.prompt.key);
      await allowInChat(gate, first.prompt);
      for (const looping of [false, true]) {
        expect((await decided('echo hi', profile, mode, { gate, looping })).verdict).toBe('ask');
      }
    }
  });
});

it.each(PROFILES)('asks again after its own card was answered under the %s profile', async profile => {
  host.scan = 'throws';
  for (const mode of MODES) {
    const gate = new ApprovalGate();
    const first = await decided('echo hi', profile, mode, { gate });
    await allowInChat(gate, first.prompt);
    expect((await decided('echo hi', profile, mode, { gate })).verdict).toBe('ask');
  }
});

it('rejects a scan past its deadline, apart from a script that does not parse', async () => {
  host.scan = 'times-out';
  await expect(scanShell('echo hi', project, [project])).rejects.toThrow('deadline');
  host.scan = 'finishes';
  await expect(scanShell('echo (', project, [project])).resolves.toBeNull();
});

/** Writes a script into the project as this chat would, so a call that runs it has its contents read. */
async function chatWrote(name: string, body: string): Promise<void> {
  await writeFile(join(project, name), body, { mode: 0o755 });
  await recordSessionWrite({ sessionId: 's1' } as ToolContext, join(project, name));
}

/** The second script does not parse as bash. */
const SCRIPTS = { 'plain.sh': '# contents\necho hi\n', 'unparsed.sh': '# contents\necho (\n' };

describe.each(['times-out', 'throws'] as const)('a scan of a chat-written script that %s', outcome => {
  beforeAll(() => chatWrote('plain.sh', SCRIPTS['plain.sh']));

  it.each(CELLS)('asks once in $mode mode under the $profile profile', async ({ profile, mode }) => {
    for (const saved of [false, true, OUTSIDE_SANDBOX_RULE]) {
      host.scan = outcome;
      host.only = 'contents';
      const { verdict, codes, prompt } = await decided('./plain.sh', profile, mode, { saved });
      expect({ saved, verdict }).toEqual({ saved, verdict: 'ask' });
      expect(codes).toContain('scan-unfinished');
      expect(prompt.allowOnce).toBe(true);
    }
  });

  it.each(PROFILES)('is not settled by an earlier chat answer under the %s profile', async profile => {
    const gate = new ApprovalGate();
    const earlier = await decided('./plain.sh', profile, 'ask', { gate });
    await allowInChat(gate, earlier.prompt);
    expect((await decided('./plain.sh', profile, 'ask', { gate })).verdict).toBe('allow');

    host.scan = outcome;
    host.only = 'contents';
    for (const mode of MODES) {
      expect((await decided('./plain.sh', profile, mode, { gate })).verdict).toBe('ask');
    }
  });

  it.each(['guard', 'none'] as const)('keeps the reason it already had under the %s profile', async profile => {
    host.scan = outcome;
    host.only = 'contents';
    expect((await decided('./plain.sh', profile, 'auto')).codes).toEqual(
      expect.arrayContaining(['session-code-unchecked', 'scan-unfinished'])
    );
  });
});

describe('a check for computed code in a chat-written script that throws', () => {
  beforeAll(() => chatWrote('push.sh', 'git push --force origin main\n'));

  it.each(CELLS)('asks once in $mode mode under the $profile profile', async ({ profile, mode }) => {
    host.computedCheckThrows = true;
    const { verdict, codes, prompt } = await decided('./push.sh', profile, mode, { saved: true });
    expect(verdict).toBe('ask');
    expect(codes).toContain('scan-unfinished');
    expect(prompt.allowOnce).toBe(true);
  });
});

describe('a chat-written script that does not parse', () => {
  beforeAll(() => chatWrote('unparsed.sh', SCRIPTS['unparsed.sh']));

  it.each(['guard', 'none'] as const)('is decided as unread contents under the %s profile', async profile => {
    const auto = await decided('./unparsed.sh', profile, 'auto');
    expect(auto.verdict).toBe('ask');
    expect(auto.codes).toContain('session-code-unchecked');
    expect(auto.codes).not.toContain('scan-unfinished');
    expect(auto.prompt.allowOnce).toBeUndefined();
    expect((await decided('./unparsed.sh', profile, 'full')).verdict).toBe('allow');
  });
});

describe.each(['times-out', 'throws'] as const)('a linked-folder rescan that %s', outcome => {
  // Outside the temp folder, which a command may reach without leaving the project.
  let folder: string;
  const linked = (): Held => ({ linkedRoots: [folder] });
  const command = (): string => `cat ${join(folder, 'notes.txt')}`;
  beforeAll(async () => {
    folder = await realpath(await mkdtempOutsideTemp('b4m-linked-'));
    await writeFile(join(folder, 'notes.txt'), 'x\n');
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  it.each(CELLS)('asks once in $mode mode under the $profile profile', async ({ profile, mode }) => {
    for (const saved of [false, true]) {
      host.scan = outcome;
      host.only = 'linked';
      const { verdict, codes, prompt } = await decided(command(), profile, mode, { ...linked(), saved });
      expect({ saved, verdict }).toEqual({ saved, verdict: 'ask' });
      expect(codes).toContain('scan-unfinished');
      expect(prompt.allowOnce).toBe(true);
    }
  });

  it.each(PROFILES)('is not settled by an earlier chat answer under the %s profile', async profile => {
    const gate = new ApprovalGate();
    const earlier = await decided(command(), profile, 'ask', { ...linked(), gate });
    await allowInChat(gate, earlier.prompt);
    expect((await decided(command(), profile, 'ask', { ...linked(), gate })).verdict).toBe('allow');

    host.scan = outcome;
    host.only = 'linked';
    for (const mode of MODES) {
      expect((await decided(command(), profile, mode, { ...linked(), gate })).verdict).toBe('ask');
    }
  });
});

describe('a scan that finishes', () => {
  it.each(MODES)('adds no ask for a read of a linked folder in %s mode', async mode => {
    const folder = await realpath(await mkdtempOutsideTemp('b4m-linked-'));
    const read = await decided(`cat ${join(folder, 'notes.txt')}`, 'none', mode, { linkedRoots: [folder] });
    expect(read.codes).not.toContain('scan-unfinished');
    await rm(folder, { recursive: true, force: true });
  });

  it.each(PROFILES)('does not carry the unfinished reason under the %s profile', async profile => {
    for (const command of COMMANDS) {
      expect((await decided(command, profile, 'auto')).codes).not.toContain('scan-unfinished');
    }
  });

  it('keeps the outcome of a command that does not parse', async () => {
    expect((await decided('echo (', 'full', 'auto')).codes).not.toContain('scan-unfinished');
  });
});
