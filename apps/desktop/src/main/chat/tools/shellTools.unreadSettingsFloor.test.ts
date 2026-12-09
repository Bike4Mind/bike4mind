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
});
