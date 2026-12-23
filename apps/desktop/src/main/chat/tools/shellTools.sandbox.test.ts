import { execFileSync } from 'node:child_process';
import { sandboxAvailable } from './sandbox';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { bashBackground } from './backgroundTools';
import { launchCommand } from './commandLaunch';
import { sandboxDenialRecord } from './sandboxDenialRecord';
import type { ChatApprovalMode } from '@shared/chat';
import { RAN_SANDBOXED_FIRST_NOTE, ranSandboxedFirstNote } from './sandboxRouting';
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
  protectedPlacesCreatable: () => false,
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

/** The state an `unsandboxed: true` request needs: a sandboxed run of `command` in this chat that was refused. */
const refusedBefore = (command: string, chatId = 's1') =>
  sandboxDenialRecord.record(chatId, command, root, [{ operation: 'file-write-create', target: '/outside/file' }]);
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

  it('asks in Approve for me for a run outside the sandbox, and never remembers it', async () => {
    refusedBefore('ls');
    const prompt = await shellApproval(
      'bash_execute',
      { command: 'ls', unsandboxed: true, unsandboxed_reason: 'needs the keychain' },
      sandboxOn
    );

    expect(prompt.sandboxed).toBe(false);
    expect(prompt.askInAuto).toBe(true);
    expect(prompt.askInFull).toBeUndefined();
    expect(prompt.stopCodes?.full).toEqual([]);
    expect(prompt.effects).toContain('escape');
    expect(prompt.allowOnce).toBe(true);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
    expect(prompt.detail).toContain('needs the keychain');
    const sandboxedKey = (await shellApproval('bash_execute', { command: 'ls' }, sandboxOn)).key;
    expect(prompt.key).not.toBe(sandboxedKey);
  });

  it('decides a run outside the sandbox whole, even when its only other stop belongs to one part', async () => {
    const command = 'git restore notes.txt && ls';
    refusedBefore(command);
    expect((await shellApproval('bash_execute', { command }, sandboxOn)).byPartWithRules).toBe(true);
    const prompt = await shellApproval('bash_execute', { command, unsandboxed: true }, sandboxOn);

    expect(prompt.reasonCodes).toEqual(expect.arrayContaining(['sandbox-escape', 'discards-changes']));
    expect(prompt.byPartWithRules).toBeUndefined();
    expect(prompt.always?.commands.some(part => part.needsRule)).toBe(false);
  });

  it('asks once for a run outside the sandbox when the scan fails, filed apart from the sandboxed run', async () => {
    host.scanFails = true;
    refusedBefore('ls');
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

describe('unsandboxed: true is honored only after a sandboxed run was refused', () => {
  afterEach(() => {
    vi.mocked(launchCommand).mockClear();
  });

  const ask = (input: Record<string, unknown>, chatId: string, approvalMode: ChatApprovalMode | null = 'auto') =>
    shellApproval(
      'bash_execute',
      { unsandboxed: true, ...input },
      { ...sandboxOn, sessionId: chatId, ...(approvalMode ? { approvalMode } : {}) }
    );

  it('runs a first-try request in the sandbox with no ask', async () => {
    const prompt = await ask({ command: 'ls' }, 'try-first-1');
    expect(prompt.sandboxed).toBe(true);
    expect(prompt.reasonCodes ?? []).not.toContain('sandbox-escape');
    expect(prompt.allowOnce).toBeUndefined();
  });

  it('asks as before after a sandboxed run of the same command failed with a denial', async () => {
    refusedBefore('ls', 'try-first-2');
    const prompt = await ask({ command: 'ls' }, 'try-first-2');
    expect(prompt.sandboxed).toBe(false);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
    expect(prompt.askInAuto).toBe(true);
  });

  it.each(['auto', 'full'] as const)('in %s: ignores a first-try request, honors one after a refusal', async mode => {
    const chat = `try-first-mode-${mode}`;
    const first = await ask({ command: 'ls' }, chat, mode);
    expect(first.sandboxed).toBe(true);
    expect(first.reasonCodes ?? []).not.toContain('sandbox-escape');
    refusedBefore('ls', chat);
    const second = await ask({ command: 'ls' }, chat, mode);
    expect(second.sandboxed).toBe(false);
    expect(second.reasonCodes).toContain('sandbox-escape');
  });

  it("keeps today's behavior when the mode is not known", async () => {
    const prompt = await ask({ command: 'ls' }, 'try-first-nomode', null);
    expect(prompt.sandboxed).toBe(false);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
  });

  it('ignores the flag when the scan fails, without dropping the unread script handling', async () => {
    host.scanFails = true;
    const prompt = await ask({ command: 'ls' }, 'try-first-scan');
    expect(prompt.reasonCodes ?? []).not.toContain('sandbox-escape');
    expect(prompt.sandboxed).toBe(true);
  });

  it('still shows the card for another reason when the flag is ignored', async () => {
    const protectedDirectory = join(root, 'protected-flagged');
    const prompt = await shellApproval(
      'bash_execute',
      { command: `touch ${protectedDirectory}/x`, unsandboxed: true },
      { ...sandboxOn, sessionId: 'try-first-other-reason', approvalMode: 'auto', protectedPaths: [protectedDirectory] }
    );
    expect(prompt.reasonCodes).toContain('protected-location');
    expect(prompt.reasonCodes).not.toContain('sandbox-escape');
  });

  it('runs in the sandbox after a run that exited 0 with no refusal, which records nothing', async () => {
    const prompt = await ask({ command: 'ls -la' }, 'try-first-3');
    expect(prompt.sandboxed).toBe(true);
    expect(prompt.reasonCodes ?? []).not.toContain('sandbox-escape');
  });

  it('does not count a different command, folder or chat as the earlier attempt', async () => {
    refusedBefore('ls', 'try-first-4');
    for (const [input, chatId] of [
      [{ command: 'ls -a' }, 'try-first-4'],
      [{ command: 'ls', cwd: join(root, 'sub') }, 'try-first-4'],
      [{ command: 'ls' }, 'try-first-other-chat'],
    ] as const) {
      expect((await ask(input, chatId)).reasonCodes ?? []).not.toContain('sandbox-escape');
    }
  });

  it('treats trailing blanks and line endings as the same command', async () => {
    refusedBefore('ls\n', 'try-first-5');
    expect((await ask({ command: 'ls  \r\n' }, 'try-first-5')).reasonCodes).toContain('sandbox-escape');
  });

  it('keeps asking in Ask mode, where the call already has a card that says it leaves the sandbox', async () => {
    const prompt = await shellApproval(
      'bash_execute',
      { command: 'ls', unsandboxed: true },
      { ...sandboxOn, sessionId: 'try-first-ask', approvalMode: 'ask' }
    );
    expect(prompt.sandboxed).toBe(false);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
  });

  it('does not try a protected-location write in the sandbox first: it runs with no profile as approved', async () => {
    const protectedDirectory = join(root, 'protected-place');
    const context = {
      ...sandboxOn,
      sessionId: 'try-first-protected',
      callId: 'try-first-protected-call',
      protectedPaths: [protectedDirectory],
    };
    const input = { command: `touch ${protectedDirectory}/x` };
    const prompt = await shellApproval('bash_execute', input, context);
    expect(prompt.reasonCodes).toContain('protected-location');
    await bashExecute.approval?.(input, context);
    await bashExecute.run(input, context);
    expect(vi.mocked(launchCommand).mock.calls.map(call => call[4])).toEqual([{ sandboxed: false, guarded: false }]);
  });

  it('leaves bash_background asking as before', async () => {
    const prompt = await shellApproval('bash_background', { command: 'ls', unsandboxed: true }, sandboxOn);
    expect(prompt.reasonCodes).toContain('sandbox-escape');
  });

  it('tells the model a run it asked to leave the sandbox ran inside it', async () => {
    const context = { ...sandboxOn, sessionId: 'try-first-6', callId: 'try-first-run', approvalMode: 'auto' as const };
    const input = { command: 'echo inside', unsandboxed: true };
    await bashExecute.approval?.(input, context);
    const result = await bashExecute.run(input, context);
    expect(result).toContain('Ran in the sandbox');
    // Exit 0 adds nothing more.
    expect(result).not.toContain('you may now call again');
    expect(result).not.toContain('will not fix it');
  });

  it('adds what to do next by how the sandboxed run ended', () => {
    expect(ranSandboxedFirstNote({ exitCode: 1, denied: true })).toContain(
      'you may now call again with `unsandboxed: true`'
    );
    expect(ranSandboxedFirstNote({ exitCode: 1, denied: false })).toContain('will not fix it');
    expect(ranSandboxedFirstNote({ exitCode: 0, denied: false })).toBe(RAN_SANDBOXED_FIRST_NOTE);
  });

  it('adds no note to a plain sandboxed run', async () => {
    const context = { ...sandboxOn, sessionId: 'try-first-7', callId: 'try-first-plain' };
    await bashExecute.approval?.({ command: 'echo inside' }, context);
    expect(await bashExecute.run({ command: 'echo inside' }, context)).not.toContain('Ran in the sandbox');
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
      refusedBefore('echo out');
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
