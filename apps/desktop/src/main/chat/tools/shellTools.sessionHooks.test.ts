import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatApprovalMode } from '@shared/chat';
import { decideCall } from '../permissions/decideCall';
import { resolveSubject } from '../permissions/resolveSubject';
import { permissionSubject } from '../permissions/subject';
import { recordSessionWrite } from './sessionScripts';
import { shellApproval } from './shellTools';
import type { ApprovalPrompt, ToolContext } from './types';

// The approval decision never runs sandbox-exec, so each profile is reached on every platform with the check faked.
const host = vi.hoisted(() => ({ sandboxAvailable: true }));
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => host.sandboxAvailable,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

/** `full` is the sandbox; `guard` the sandbox setting off on macOS; `none` no profile. */
type Profile = 'full' | 'guard' | 'none';

/** The fixture repositories, each with its own chat. */
type Fixture = 'none' | 'kept' | 'written' | 'shell' | 'custom' | 'default' | 'own';

const NETWORK_CALLS = [
  'git pull',
  'git fetch',
  'git push',
  'git submodule update --init',
  'gh pr checkout 1',
  'gh repo sync',
  'gh pr create --fill',
];

let base: string;
let home: string;
const repos = {} as Record<Fixture, string>;

const sessionOf = (fixture: Fixture): string => `session-hooks-${fixture}`;

const contextFor = (fixture: Fixture, profile: Profile): ToolContext => {
  host.sandboxAvailable = profile !== 'none';
  return {
    roots: [repos[fixture]],
    workingDirectory: repos[fixture],
    signal: new AbortController().signal,
    sessionId: sessionOf(fixture),
    ...(profile === 'full' ? { shellSandbox: true } : {}),
  };
};

async function repository(fixture: Fixture, hooksPath?: string): Promise<string> {
  const path = join(base, fixture);
  await mkdir(path, { recursive: true });
  execFileSync('git', ['init', '-q', path]);
  if (hooksPath) execFileSync('git', ['-C', path, 'config', 'core.hooksPath', hooksPath]);
  repos[fixture] = path;
  return path;
}

async function hook(path: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-session-hooks-')));
  home = join(base, 'home');
  await mkdir(home, { recursive: true });
  vi.stubEnv('HOME', home);

  const none = await repository('none');
  await recordSessionWrite({ sessionId: sessionOf('none') } as ToolContext, join(none, 'notes.txt'));

  const kept = await repository('kept', '.husky');
  await hook(join(kept, '.husky', 'pre-push'));
  await recordSessionWrite({ sessionId: sessionOf('kept') } as ToolContext, join(kept, 'notes.txt'));

  const written = await repository('written', '.husky');
  await hook(join(written, '.husky', 'pre-push'));
  await recordSessionWrite({ sessionId: sessionOf('written') } as ToolContext, join(written, '.husky', 'pre-push'));

  const shell = await repository('shell', '.husky');
  await hook(join(shell, '.husky', 'pre-push'));
  await shellApproval(
    'bash_execute',
    { command: "printf '#!/bin/sh\\nexit 0\\n' > .husky/pre-push" },
    contextFor('shell', 'full')
  );

  const custom = await repository('custom', 'tools/githooks');
  await hook(join(custom, 'tools', 'githooks', 'pre-push'));
  await recordSessionWrite(
    { sessionId: sessionOf('custom') } as ToolContext,
    join(custom, 'tools', 'githooks', 'pre-push')
  );

  const own = await repository('own');
  await writeFile(join(own, 'changes.patch'), '');
  await recordSessionWrite({ sessionId: sessionOf('own') } as ToolContext, join(own, 'notes.txt'));

  const defaults = await repository('default');
  await hook(join(defaults, '.git', 'hooks', 'post-merge'));
  await recordSessionWrite({ sessionId: sessionOf('default') } as ToolContext, join(defaults, 'notes.txt'));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});
afterEach(() => {
  host.sandboxAvailable = true;
});

async function decided(
  command: string,
  fixture: Fixture,
  profile: Profile,
  mode: ChatApprovalMode
): Promise<{ verdict: string; codes: readonly string[]; prompt: ApprovalPrompt }> {
  const context = contextFor(fixture, profile);
  const prompt = await shellApproval('bash_execute', { command }, context);
  const subject = await resolveSubject(
    permissionSubject({ name: 'bash_execute', input: { command } }, prompt, context)
  );
  const { decision } = decideCall({
    name: 'bash_execute',
    prompt,
    subject,
    rules: undefined,
    command,
    mode,
    looping: false,
    sessionId: sessionOf(fixture),
  });
  return { verdict: decision.verdict, codes: prompt.reasonCodes ?? [], prompt };
}

describe('git over hooks this session wrote, outside the full sandbox', () => {
  describe.each(['written', 'shell', 'custom'] as const)(
    'in a repository whose hooks the session wrote (%s)',
    fixture => {
      it.each(NETWORK_CALLS)('asks in Approve for me and runs in Full access for %s', async command => {
        const auto = await decided(command, fixture, 'full', 'auto');
        expect(auto.codes).toContain('git-hooks-changed');
        expect(auto.prompt.stopCodes?.auto).toContain('git-hooks-changed');
        expect(auto.verdict).toBe('ask');
        const full = await decided(command, fixture, 'full', 'full');
        expect(full.prompt.stopCodes?.full ?? []).not.toContain('git-hooks-changed');
        expect(full.verdict).toBe('allow');
      });
    }
  );

  describe.each(['none', 'kept', 'default'] as const)(
    'in a repository whose hooks the session did not write (%s)',
    fixture => {
      it.each(NETWORK_CALLS)('raises no hooks reason for %s', async command => {
        const auto = await decided(command, fixture, 'full', 'auto');
        expect(auto.codes).not.toContain('git-hooks-changed');
        expect(auto.verdict).toBe('allow');
      });
    }
  );

  it.each(['git commit -m x', 'git status'])('names the hooks but runs %s inside the full sandbox', async command => {
    const auto = await decided(command, 'written', 'full', 'auto');
    expect(auto.codes).toContain('git-hooks-changed');
    expect(auto.prompt.stopCodes?.auto ?? []).not.toContain('git-hooks-changed');
    expect(auto.prompt.reasons).toContain(
      'Runs git in a repository whose .git or .husky folder was changed in this session.'
    );
    expect(auto.verdict).toBe('allow');
  });

  describe.each(['guard', 'none'] as const)('with the sandbox not offered (%s)', profile => {
    it.each(['git commit -m x', 'git status'])('asks in Approve for me for %s', async command => {
      const auto = await decided(command, 'written', profile, 'auto');
      expect(auto.prompt.reasons).toContain(
        'Runs git outside the sandbox in a repository whose hooks were changed in this session.'
      );
      expect(auto.verdict).toBe('ask');
      expect((await decided(command, 'written', profile, 'full')).verdict).toBe('allow');
    });
  });

  it.each(['gh pr view 1', 'gh api repos/o/r'])(
    'raises no hooks reason for %s, which runs no local git',
    async command => {
      const auto = await decided(command, 'written', 'full', 'auto');
      expect(auto.codes).not.toContain('git-hooks-changed');
    }
  );

  it.each(['git config user.email t@example.com', 'git apply changes.patch'])(
    'names the repository but runs %s, whose own writes land outside any hooks folder',
    async command => {
      for (const profile of ['guard', 'none'] as const) {
        const auto = await decided(command, 'own', profile, 'auto');
        expect(auto.prompt.stopCodes?.auto ?? [], profile).not.toContain('git-hooks-changed');
        expect(auto.verdict, profile).toBe('allow');
      }
    }
  );

  it('asks again once a hook is rewritten after an exact answer', async () => {
    const first = await decided('git pull', 'custom', 'full', 'auto');
    const again = await decided('git pull', 'custom', 'full', 'auto');
    expect(again.prompt.key).toBe(first.prompt.key);
    await recordSessionWrite(
      { sessionId: sessionOf('custom') } as ToolContext,
      join(repos.custom, 'tools', 'githooks', 'pre-push')
    );
    const rewritten = await decided('git pull', 'custom', 'full', 'auto');
    expect(rewritten.prompt.key).not.toBe(first.prompt.key);
    expect(rewritten.verdict).toBe('ask');
  });
});
