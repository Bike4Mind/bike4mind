import { execFileSync } from 'node:child_process';
import { sandboxAvailable } from './sandbox';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { bashBackground } from './backgroundTools';
import { launchCommand } from './commandLaunch';
import { bashExecute, shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./commandLaunch', async importOriginal => {
  const actual = await importOriginal<typeof import('./commandLaunch')>();
  // Records the routing it was handed, then launches a no-op so no test starts the approved program (a cold
  // Swift or Nix start alone can outlast the test timeout) or needs sandbox-exec.
  return {
    ...actual,
    launchCommand: vi.fn((_command: string, roots: readonly string[], protectedPaths: readonly string[], cwd: string) =>
      actual.launchCommand('true', roots, protectedPaths, cwd)
    ),
  };
});

// The approval decision never runs sandbox-exec, so it is tested on every platform with the check faked.
const host = vi.hoisted(() => ({ sandboxAvailable: true, scanFails: false }));
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => host.sandboxAvailable,
}));
vi.mock('./shellScan', async importOriginal => {
  const actual = await importOriginal<typeof import('./shellScan')>();
  return {
    ...actual,
    scanShell: (...args: Parameters<typeof actual.scanShell>) =>
      host.scanFails ? Promise.reject(new Error('scan failed')) : actual.scanShell(...args),
  };
});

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
afterEach(() => {
  host.sandboxAvailable = true;
  host.scanFails = false;
});

describe('shell approval with the sandbox on', () => {
  it('runs a command it cannot follow without asking, since the sandbox bounds it', async () => {
    const off = await shellApproval('bash_execute', { command: '$CMD' }, sandboxOff);
    const on = await shellApproval('bash_execute', { command: '$CMD' }, sandboxOn);

    expect(off.askInAuto).toBe(true);
    expect(on.askInAuto).toBeUndefined();
    expect(on.askInFull).toBeUndefined();
    expect(on.sandboxed).toBe(true);
  });

  it('contains a shell reading its script from standard input, and asks for it with the sandbox off', async () => {
    const command = 'bash <<EOF\ngit push --force\nEOF';
    const off = await shellApproval('bash_execute', { command }, sandboxOff);
    const on = await shellApproval('bash_execute', { command }, sandboxOn);

    expect(off.reasonCodes).toContain('unfollowable');
    expect(off).toMatchObject({ askInAuto: true, askInFull: true });
    expect(on.reasonCodes).toContain('unfollowable');
    expect(on.sandboxed).toBe(true);
    expect(on.askInAuto).toBeUndefined();
    expect(on.askInFull).toBeUndefined();
  });

  it('keeps asking for a command it cannot follow when the sandbox is unavailable', async () => {
    host.sandboxAvailable = false;
    const prompt = await shellApproval('bash_execute', { command: '$CMD' }, sandboxOn);

    expect(prompt.sandboxed).toBeUndefined();
    expect(prompt.askInAuto).toBe(true);
  });

  it('keeps asking for a command it cannot follow that also needs the network, which runs outside', async () => {
    const prompt = await shellApproval('bash_execute', { command: 'eval "$X"; curl https://example.com' }, sandboxOn);

    expect(prompt.sandboxed).toBe(false);
    expect(prompt.askInAuto).toBe(true);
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

  it('runs git that signs outside the sandbox, which blocks the signing agent, and asks every time', async () => {
    const signed = await realpath(await mkdtemp(join(tmpdir(), 'b4m-sandbox-signed-')));
    try {
      execFileSync('git', ['init', '-q', signed]);
      execFileSync('git', ['-C', signed, 'config', 'commit.gpgsign', 'true']);
      const context = { ...sandboxOn, roots: [signed], workingDirectory: signed };
      for (const command of ['git commit --allow-empty -m test', 'git -c commit.gpgsign=false commit -S -m test']) {
        const prompt = await shellApproval('bash_execute', { command }, context);
        expect(prompt.sandboxed, command).toBe(false);
        expect(prompt.reasonCodes, command).toContain('git-signing');
        expect(prompt.askInAuto, command).toBe(true);
        expect(prompt.allowOnce, command).toBe(true);
      }
      const unsigned = await shellApproval('bash_execute', { command: 'git commit --allow-empty -m test' }, sandboxOn);
      expect(unsigned.sandboxed).toBe(true);
    } finally {
      await rm(signed, { recursive: true, force: true });
    }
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
    expect(prompt.askInFull).toBe(true);
    expect(prompt.allowOnce).toBe(true);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
    expect(prompt.detail).toContain('needs the keychain');
    const sandboxedKey = (await shellApproval('bash_execute', { command: 'ls' }, sandboxOn)).key;
    expect(prompt.key).not.toBe(sandboxedKey);
  });

  it('decides a run outside the sandbox whole, even when its only other stop belongs to one part', async () => {
    const command = 'git restore notes.txt && ls';
    expect((await shellApproval('bash_execute', { command }, sandboxOn)).byPartWithRules).toBe(true);
    const prompt = await shellApproval('bash_execute', { command, unsandboxed: true }, sandboxOn);

    expect(prompt.reasonCodes).toEqual(expect.arrayContaining(['sandbox-escape', 'discards-changes']));
    expect(prompt.byPartWithRules).toBeUndefined();
    expect(prompt.always?.commands.some(part => part.needsRule)).toBe(false);
  });

  it('asks once for a run outside the sandbox when the scan fails, filed apart from the sandboxed run', async () => {
    host.scanFails = true;
    const sandboxedKey = (await shellApproval('bash_execute', { command: 'ls' }, sandboxOn)).key;
    const prompt = await shellApproval('bash_execute', { command: 'ls', unsandboxed: true }, sandboxOn);

    expect(prompt.sandboxed).toBe(false);
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBe(true);
    expect(prompt.allowOnce).toBe(true);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
    expect(prompt.key).not.toBe(sandboxedKey);
  });

  it.skipIf(!sandboxAvailable())('asks to leave the guard-only profile when the sandbox is off', async () => {
    const prompt = await shellApproval('bash_execute', { command: 'ls', unsandboxed: true }, sandboxOff);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
    expect(prompt.allowOnce).toBe(true);
  });

  it('records a nesting route whether or not the sandbox is on', async () => {
    for (const context of [sandboxOn, sandboxOff]) {
      const prompt = await shellApproval('bash_execute', { command: 'swift build' }, context);
      expect(prompt.sandboxRoute).toBe('nesting');
      expect(prompt.reasonCodes ?? []).not.toContain('sandbox-escape');
    }
  });
});

describe('the approved routing reaches the launch', () => {
  const guardHere = sandboxAvailable();
  const launchOptions = () => vi.mocked(launchCommand).mock.calls.map(call => call[4]);

  afterEach(() => {
    vi.mocked(launchCommand).mockClear();
  });

  describe('foreground', () => {
    const runApproved = async (input: Record<string, unknown>, context: ToolContext) => {
      await bashExecute.approval?.(input, context);
      await bashExecute.run(input, context);
    };

    it('launches an approved sandboxed command with { sandboxed: true }', async () => {
      await runApproved({ command: 'echo inside' }, { ...sandboxOn, callId: 'fg-sandboxed' });
      expect(launchOptions()).toEqual([{ sandboxed: true, guarded: false }]);
    });

    it('launches a command approved to run outside, because it needs the network, with { sandboxed: false }', async () => {
      await runApproved({ command: 'git remote -v' }, { ...sandboxOn, callId: 'fg-network' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: guardHere }]);
    });

    it('launches a program that starts its own sandbox with no profile', async () => {
      await runApproved({ command: 'swift build' }, { ...sandboxOn, callId: 'fg-nesting' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: false }]);
    });

    it('keeps the guard for a call that mixes a nesting program with another part', async () => {
      await runApproved({ command: 'swift build; true' }, { ...sandboxOff, callId: 'fg-mixed' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: guardHere }]);
    });

    it('gives a mixed call the full sandbox when it is on', async () => {
      await runApproved({ command: 'swift build; true' }, { ...sandboxOn, callId: 'fg-mixed-on' });
      expect(launchOptions()).toEqual([{ sandboxed: true, guarded: false }]);
    });

    it('allows a cd beside a nesting program', async () => {
      await runApproved({ command: 'cd . && swift build' }, { ...sandboxOn, callId: 'fg-cd' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: false }]);
    });

    it('launches a program that starts its own sandbox with no profile when the setting is off', async () => {
      await runApproved({ command: 'nix-store --version' }, { ...sandboxOff, callId: 'fg-nesting-off' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: false }]);
    });

    it('launches an unsandboxed request with { sandboxed: false }', async () => {
      await runApproved({ command: 'echo out', unsandboxed: true }, { ...sandboxOn, callId: 'fg-escape' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: false }]);
    });

    it('launches unsandboxed when the setting is off', async () => {
      await runApproved({ command: 'echo off' }, { ...sandboxOff, callId: 'fg-off' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: guardHere }]);
    });
  });

  describe('background', () => {
    let registry: BackgroundProcessRegistry;
    beforeAll(() => {
      registry = new BackgroundProcessRegistry({ output: () => undefined, status: () => undefined });
    });
    afterAll(() => registry.shutdown());

    const runApproved = async (input: Record<string, unknown>, context: ToolContext) => {
      const withRegistry = { ...context, background: registry };
      await bashBackground.approval?.(input, withRegistry);
      await bashBackground.run(input, withRegistry);
    };

    it('launches an approved sandboxed command with { sandboxed: true }', async () => {
      await runApproved({ command: 'echo inside' }, { ...sandboxOn, callId: 'bg-sandboxed' });
      expect(launchOptions()).toEqual([{ sandboxed: true, guarded: false }]);
    });

    it('launches a command approved to run outside, because it needs the network, with { sandboxed: false }', async () => {
      await runApproved({ command: 'git remote -v' }, { ...sandboxOn, callId: 'bg-network' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: guardHere }]);
    });

    it('launches unsandboxed when the setting is off', async () => {
      await runApproved({ command: 'echo off' }, { ...sandboxOff, callId: 'bg-off' });
      expect(launchOptions()).toEqual([{ sandboxed: false, guarded: guardHere }]);
    });
  });
});
