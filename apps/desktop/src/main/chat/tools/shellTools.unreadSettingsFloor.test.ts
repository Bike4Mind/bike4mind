import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hardFloor } from '../permissions/hardFloor';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));
// A command the scan cannot read at all: the branch shellTools.settingsFloor.test.ts never reaches.
vi.mock('./shellScan', async importOriginal => ({
  ...(await importOriginal<typeof import('./shellScan')>()),
  scanShell: async () => null,
}));

let root: string;
let context: ToolContext;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-unread-settings-floor-')));
  context = { roots: [root], workingDirectory: root, signal: new AbortController().signal };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const floor = async (command: string) => hardFloor(await shellApproval('bash_execute', { command }, context), command);

describe('settings-write floor on a command the scan cannot read', () => {
  it('holds a command that names a permission settings file, so it asks in every mode', async () => {
    const verdict = await floor('cat new.json > .claude/settings.json');
    expect(verdict.kind).toBe('ask');
    expect(verdict.kind === 'ask' && verdict.stops.map(([code]) => code)).toContain('settings-write-unfollowable');
  });

  it('leaves a command that names no settings file to the mode', async () => {
    expect((await floor('cat new.json > out.json')).kind).toBe('clear');
  });

  it.each([
    ['git push --force origin main', 'force-push'],
    ['npm publish', 'publish'],
    ['gh pr merge 12', 'pr-merge'],
    ['git clean -fdx', 'git-clean'],
    ['env', 'environment-dump'],
    ['jq -n env', 'environment-dump'],
    ["gh api user --jq '$ENV'", 'environment-dump'],
  ])('holds %s behind an unreadable wrapper, however it is padded', async (part, code) => {
    for (const command of [`${'true; '.repeat(4000)}${part}`, `cd x && ${part}`, `echo $(date) && ${part}`]) {
      const verdict = await floor(command);
      expect(verdict.kind).toBe('ask');
      expect(verdict.kind === 'ask' && verdict.stops.map(([stopCode]) => stopCode)).toContain(code);
    }
  });

  it('leaves an unreadable command with no floor part to the mode', async () => {
    expect((await floor(`${'true; '.repeat(4000)}git status`)).kind).toBe('clear');
  });
});
