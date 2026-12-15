import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandEnv, launchCommand } from './commandLaunch';
import type { SandboxedCommand } from './sandbox';

// Runs on every platform: the macOS-only pieces of sandbox.ts are faked.
const host = vi.hoisted(() => ({ available: true }));
vi.mock('./sandbox', () => ({
  sandboxAvailable: () => host.available,
  protectedOnlyCommand: vi.fn(async (): Promise<SandboxedCommand> => ({
    executable: '/usr/bin/sandbox-exec',
    args: ['-f', 'guard.sb'],
    cleanup: async () => undefined,
  })),
  sandboxCommand: vi.fn(async (): Promise<SandboxedCommand> => ({
    executable: '/usr/bin/sandbox-exec',
    args: ['-f', 'profile.sb'],
    sandboxed: true,
    cleanup: async () => undefined,
  })),
}));
// A `\\wsl.localhost\...` folder reads as a WSL distro on any host, as on Windows.
vi.mock('../../wsl/wslPath', async importOriginal => {
  const actual = await importOriginal<typeof import('../../wsl/wslPath')>();
  return { ...actual, wslLocation: (directory: string) => actual.parseWslPath(directory) };
});
vi.mock('./userPath', () => ({
  resolveUserPath: async () => '/usr/bin',
  resolveLoginShellVariables: async () => ({}),
}));

const AGENT_VARIABLES = {
  SSH_AUTH_SOCK: '/private/tmp/agent.sock',
  ssh_auth_sock: '/private/tmp/agent-lower.sock',
  TMUX: '/private/tmp/tmux-501/default,1,0',
  TMUX_PANE: '%1',
  tmux_tmpdir: '/private/tmp/tmux',
};

describe('launchCommand with the sandbox routing', () => {
  afterEach(() => {
    host.available = true;
  });

  it('launches through the sandbox when approval routed the command there', async () => {
    const launch = await launchCommand('echo hi', ['/work'], ['/work/.env'], '/work', { sandboxed: true });
    const { sandboxCommand } = await import('./sandbox');

    expect(launch.sandboxed).toBe(true);
    expect(launch.executable).toBe('/usr/bin/sandbox-exec');
    expect(sandboxCommand).toHaveBeenCalledWith('echo hi', ['/work'], ['/work/.env'], undefined, undefined, undefined);
  });

  it('hands the proxy launch to the sandbox only for a call on the proxy route', async () => {
    const network = { env: { HTTPS_PROXY: 'http://call-x:x@127.0.0.1:1' }, gitConfig: [] };
    await launchCommand('gh pr view 1', ['/work'], [], '/work', { sandboxed: true, network });
    const { sandboxCommand } = await import('./sandbox');

    expect(sandboxCommand).toHaveBeenLastCalledWith('gh pr view 1', ['/work'], [], network, undefined, undefined);
  });

  it("hands an install's folders and variables to the sandbox", async () => {
    const install = { folders: ['/store'], env: { npm_config_cache: '/cache' } };
    await launchCommand('pnpm install', ['/work'], [], '/work', { sandboxed: true, install });
    const { sandboxCommand } = await import('./sandbox');

    expect(sandboxCommand).toHaveBeenLastCalledWith('pnpm install', ['/work'], [], undefined, undefined, install);
  });

  it('tells the sandbox a call is a nix shell|develop|run call only when approval marked it', async () => {
    await launchCommand('nix develop -c true', ['/work'], [], '/work', { sandboxed: true, nixDaemon: true });
    const { sandboxCommand } = await import('./sandbox');

    expect(sandboxCommand).toHaveBeenLastCalledWith('nix develop -c true', ['/work'], [], undefined, true, undefined);
  });

  it('launches plain bash for a command with no profile', async () => {
    const launch = await launchCommand('echo hi', ['/work'], [], '/work', { sandboxed: false, guarded: false });
    const bare = await launchCommand('echo hi', ['/work'], [], '/work');

    expect(launch.sandboxed).toBeUndefined();
    expect(launch.executable).toBe('/bin/bash');
    expect(bare.executable).toBe('/bin/bash');
  });

  it('launches a guarded command under the protected-locations profile only', async () => {
    const { protectedOnlyCommand } = await import('./sandbox');
    const launch = await launchCommand('echo hi', ['/work'], ['/work/.env'], '/work', { guarded: true });

    expect(launch.sandboxed).toBeUndefined();
    expect(launch.args).toEqual(['-f', 'guard.sb']);
    expect(protectedOnlyCommand).toHaveBeenCalledWith('echo hi', ['/work/.env'], 'default', ['/work']);
  });

  it('launches an agent CLI under the engine variant of the protected-locations profile', async () => {
    const { protectedOnlyCommand } = await import('./sandbox');
    await launchCommand('claude -p x', ['/work'], ['/work/.env'], '/work', { guarded: true, engineState: true });
    expect(protectedOnlyCommand).toHaveBeenLastCalledWith('claude -p x', ['/work/.env'], 'engine', ['/work']);
  });

  it('refuses rather than running with no profile when a guarded command finds no sandbox-exec', async () => {
    host.available = false;
    await expect(launchCommand('echo hi', ['/work'], [], '/work', { guarded: true })).rejects.toThrow(
      /protected-paths profile, which is unavailable here, so it was not run/
    );
  });

  it('refuses rather than running with no profile when an agent CLI planned for the engine profile finds no sandbox-exec', async () => {
    host.available = false;
    await expect(
      launchCommand('claude -p x', ['/work'], [], '/work', { guarded: true, engineState: true })
    ).rejects.toThrow(/protected-paths profile, which is unavailable here, so it was not run/);
  });

  it('refuses rather than running with no profile when a guarded command runs from a WSL folder', async () => {
    const debian = '\\\\wsl.localhost\\Debian\\home\\me';
    await expect(launchCommand('echo hi', [debian], [], debian, { guarded: true })).rejects.toThrow(
      /protected-paths profile, which is unavailable here, so it was not run/
    );
  });

  it('refuses rather than running outside when a routed command finds no sandbox', async () => {
    host.available = false;
    await expect(launchCommand('echo hi', [], [], '/work', { sandboxed: true })).rejects.toThrow(/sandbox/);
  });
});

describe('commandEnv for a sandboxed launch', () => {
  afterEach(() => vi.unstubAllEnvs());

  const stubAgentVariables = () => {
    for (const [name, value] of Object.entries(AGENT_VARIABLES)) vi.stubEnv(name, value);
  };

  it('drops the ssh agent and tmux variables, in any letter case, and marks the sandbox', async () => {
    stubAgentVariables();
    const launch = await launchCommand('true', [], [], '/work', { sandboxed: true });

    const env = await commandEnv(launch, { TMUX_EXTRA: 'x' });

    const names = Object.keys(env).map(name => name.toUpperCase());
    expect(names).not.toContain('SSH_AUTH_SOCK');
    expect(names.filter(name => name.startsWith('TMUX'))).toEqual([]);
    expect(env.B4M_DESKTOP_SANDBOX).toBe('1');
  });

  it('makes the turbo cache read-only, unless the user already chose a cache setting', async () => {
    vi.stubEnv('TURBO_CACHE', undefined);
    const launch = await launchCommand('true', [], [], '/work', { sandboxed: true });
    expect((await commandEnv(launch)).TURBO_CACHE).toBe('local:r');

    vi.stubEnv('TURBO_CACHE', 'local:rw,remote:r');
    expect((await commandEnv(launch)).TURBO_CACHE).toBe('local:rw,remote:r');
  });

  it.skipIf(process.platform === 'win32')('leaves the turbo cache alone outside the sandbox', async () => {
    vi.stubEnv('TURBO_CACHE', undefined);
    const launch = await launchCommand('true', [], [], '/work', { sandboxed: false });
    expect((await commandEnv(launch)).TURBO_CACHE).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('keeps them for a command that is not sandboxed', async () => {
    stubAgentVariables();
    const launch = await launchCommand('true', [], [], '/work', { sandboxed: false });

    const env = await commandEnv(launch);

    expect(env.SSH_AUTH_SOCK).toBe(AGENT_VARIABLES.SSH_AUTH_SOCK);
    expect(env.TMUX).toBe(AGENT_VARIABLES.TMUX);
    expect(env.TMUX_PANE).toBe(AGENT_VARIABLES.TMUX_PANE);
    expect(env.B4M_DESKTOP_SANDBOX).toBeUndefined();
  });
});
