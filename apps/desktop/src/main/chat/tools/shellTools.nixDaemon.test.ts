import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchCommand } from './commandLaunch';
import { NIX_DAEMON_SOCKETS, nixDaemonAccess } from './nixTrust';
import { takeNixDaemonCall } from './sandboxRouting';
import { bashExecute, shellApproval } from './shellTools';
import type { ToolContext } from './types';

const profiles = vi.hoisted(() => ({ written: [] as string[] }));

vi.mock('./commandLaunch', async importOriginal => {
  const actual = await importOriginal<typeof import('./commandLaunch')>();
  const { sandboxCommand } = await import('./sandbox');
  // Writes the profile a sandboxed launch would get, then runs a no-op outside it, so no test needs sandbox-exec
  // or Nix.
  return {
    ...actual,
    launchCommand: vi.fn(
      async (
        command: string,
        roots: readonly string[],
        protectedPaths: readonly string[],
        cwd: string,
        options: { sandboxed?: boolean; nixDaemon?: boolean } = {}
      ) => {
        if (options.sandboxed) {
          const launch = await sandboxCommand(command, roots, protectedPaths, undefined, options.nixDaemon);
          profiles.written.push(await readFile(launch.args[1] ?? '', 'utf8'));
          await launch.cleanup();
        }
        return actual.launchCommand('true', roots, protectedPaths, cwd);
      }
    ),
  };
});

vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => false,
}));

vi.mock('./nixTrust', async importOriginal => {
  const actual = await importOriginal<typeof import('./nixTrust')>();
  return {
    ...actual,
    nixDaemonAccess: vi.fn(async () => ({
      sockets: actual.NIX_DAEMON_SOCKETS,
      cacheDirectory: '/Users/someone/Library/Caches/bike4mind-desktop/nix',
    })),
  };
});

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: vi.fn(async () => process.env.PATH ?? ''),
}));

const NIX_SENTENCE =
  'This nix call can reach the Nix daemon, which can fetch from the network; programs it starts can too.';

let root: string;
let context: ToolContext;
let callCount = 0;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-nix-approval-')));
  context = { roots: [root], workingDirectory: root, signal: new AbortController().signal, sessionId: 's-nix' };
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  profiles.written = [];
  vi.mocked(launchCommand).mockClear();
  vi.mocked(nixDaemonAccess).mockClear();
});

/** Approves then runs `command` with the sandbox on, as ChatService does; returns the approval and launch options. */
async function approveAndRun(command: string) {
  const call: ToolContext = { ...context, shellSandbox: true, callId: `nix-${++callCount}` };
  const approval = await shellApproval('bash_execute', { command }, call);
  await bashExecute.run({ command }, call);
  const options = vi.mocked(launchCommand).mock.calls.at(-1)?.[4];
  const key = { sessionId: call.sessionId, callId: call.callId, tool: 'bash_execute', cwd: '', command };
  return { approval, options, key };
}

const socketRule = `(literal "${NIX_DAEMON_SOCKETS[0]}")`;

describe.skipIf(process.platform !== 'darwin')('a call that is one nix shell|develop|run', () => {
  it.each(['nix shell nixpkgs#hello -c hello', 'nix develop -c true', 'nix run nixpkgs#hello'])(
    '%s is marked, carries the outbound reason, and launches with the daemon socket',
    async command => {
      const { approval, options, key } = await approveAndRun(command);

      expect(approval.sandboxed).toBe(true);
      expect(approval.reasons).toContain(NIX_SENTENCE);
      expect(approval.reasonCodes).toContain('outbound');
      // Decided like other outbound calls: no Approve for me stop of its own.
      expect(approval.stopCodes?.auto ?? []).not.toContain('outbound');
      expect(options).toMatchObject({ sandboxed: true, nixDaemon: true });
      expect(profiles.written).toHaveLength(1);
      expect(profiles.written[0]).toContain(socketRule);
      expect(nixDaemonAccess).toHaveBeenCalledTimes(1);
      // The mark was used by this run and is gone.
      expect(takeNixDaemonCall(key)).toBe(false);
    }
  );
});

describe.skipIf(process.platform !== 'darwin')('a call that is not only a nix shell|develop|run', () => {
  it.each([
    'nix shell nixpkgs#hello -c hello | cat',
    'ls && nix develop -c true',
    'nix run nixpkgs#hello; ls',
    'echo $(nix run nixpkgs#hello)',
    'nix build .#default',
    'ls',
  ])('%s gets no mark and runs in the full sandbox without the daemon socket', async command => {
    const { approval, options } = await approveAndRun(command);

    expect(approval.reasons ?? []).not.toContain(NIX_SENTENCE);
    expect(options?.nixDaemon).toBeUndefined();
    for (const profile of profiles.written) expect(profile).not.toContain('/nix/var');
    expect(nixDaemonAccess).not.toHaveBeenCalled();
  });
});
