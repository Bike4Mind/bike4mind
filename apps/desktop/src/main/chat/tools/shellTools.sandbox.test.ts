import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sandboxAvailable } from './sandbox';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

let root: string;
let sandboxOn: ToolContext;
let sandboxOff: ToolContext;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-sandbox-approval-')));
  await writeFile(join(root, 'notes.txt'), 'hello\n');
  execFileSync('git', ['init', '-q', root]);
  sandboxOff = { roots: [root], workingDirectory: root, signal: new AbortController().signal, sessionId: 's1' };
  sandboxOn = { ...sandboxOff, shellSandbox: true };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!sandboxAvailable())('shell approval with the sandbox on', () => {
  it('runs a command it cannot follow without asking, since the sandbox bounds it', async () => {
    const off = await shellApproval('bash_execute', { command: '$CMD' }, sandboxOff);
    const on = await shellApproval('bash_execute', { command: '$CMD' }, sandboxOn);

    expect(off.askInAuto).toBe(true);
    expect(on.askInAuto).toBeUndefined();
    expect(on.askInFull).toBeUndefined();
    expect(on.sandboxed).toBe(true);
  });

  it('still asks when the part it cannot follow is git, which can discard work inside the folder', async () => {
    const prompt = await shellApproval('bash_execute', { command: 'git reset --hard HEAD~1' }, sandboxOn);
    expect(prompt.sandboxed).toBe(true);
    expect(prompt.askInAuto).toBe(true);
  });

  it('contains code the scan cannot read, rather than sending it outside the sandbox', async () => {
    const command = 'F=/elsewhere/x.txt; eval "echo x > $F"';
    const prompt = await shellApproval('bash_execute', { command }, sandboxOn);
    expect(prompt.sandboxed).toBe(true);
  });

  it('leaves a command that needs the network to the rules it had', async () => {
    const command = 'git clone https://example.com/repo.git';
    const off = await shellApproval('bash_execute', { command }, sandboxOff);
    const on = await shellApproval('bash_execute', { command }, sandboxOn);

    expect(on.sandboxed).toBe(false);
    expect(on.askInAuto).toBe(off.askInAuto);
    expect(on.reasonCodes).toEqual(off.reasonCodes);
  });

  it('still asks for what the sandbox does not settle', async () => {
    const prompt = await shellApproval('bash_execute', { command: 'cat .env' }, sandboxOn);
    expect(prompt.sandboxed).toBe(true);
    expect(prompt.askInAuto).toBe(true);
  });

  it('asks every time for a run outside the sandbox, and never remembers it', async () => {
    const prompt = await shellApproval(
      'bash_execute',
      { command: 'ls', unsandboxed: true, unsandboxed_reason: 'needs the keychain' },
      sandboxOn
    );

    expect(prompt.sandboxed).toBe(false);
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBeUndefined();
    expect(prompt.allowOnce).toBe(true);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
    expect(prompt.detail).toContain('needs the keychain');
    const sandboxedKey = (await shellApproval('bash_execute', { command: 'ls' }, sandboxOn)).key;
    expect(prompt.key).not.toBe(sandboxedKey);
  });

  it('ignores a request to leave the sandbox when the sandbox is off', async () => {
    const prompt = await shellApproval('bash_execute', { command: 'ls', unsandboxed: true }, sandboxOff);
    expect(prompt.sandboxed).toBeUndefined();
    expect(prompt.reasonCodes ?? []).not.toContain('sandbox-escape');
  });
});
