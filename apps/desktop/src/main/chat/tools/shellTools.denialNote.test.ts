import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sandboxDenialRecord } from './sandboxDenialRecord';
import type { FinishOptions, SandboxDenial } from './sandboxDenials';
import { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { ForegroundCommandRegistry } from './ForegroundCommandRegistry';
import { bashExecute } from './shellTools';
import { approvedRun } from './shellApproval.testHelper';
import type { ToolContext } from './types';

const watch = vi.hoisted(() => ({
  denials: [] as SandboxDenial[] | null,
  finish: vi.fn(),
  release: vi.fn(),
}));

// The run is plain bash marked as sandboxed, so the note's wiring is tested without sandbox-exec.
vi.mock('./commandLaunch', async importOriginal => ({
  ...(await importOriginal<typeof import('./commandLaunch')>()),
  launchCommand: vi.fn(async (command: string) => ({
    executable: '/bin/bash',
    args: ['-c', command],
    sandboxed: true,
    denialTag: 'b4m-sandbox-run-test',
    cleanup: async () => undefined,
  })),
}));
vi.mock('./sandboxDenials', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandboxDenials')>()),
  watchDenials: vi.fn(async () => ({ finish: watch.finish, release: watch.release })),
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

let root: string;
let context: ToolContext;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-denial-note-')));
  context = { roots: [root], workingDirectory: root, signal: new AbortController().signal, sessionId: 's1' };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  watch.finish.mockReset().mockImplementation(async () => watch.denials);
  watch.release.mockReset();
});

const run = (command: string) => approvedRun(bashExecute, { command }, context);

describe.skipIf(process.platform === 'win32')('what a sandboxed bash_execute reports for the approval log', () => {
  it.skipIf(process.platform !== 'darwin')(
    'carries exit status, both denial counts, duration, the flag and the key hash',
    async () => {
      watch.denials = [
        { operation: 'file-write-create', target: '/elsewhere/out.txt' },
        { operation: 'file-write-data', target: `${homedir()}/.local/state/x/slot` },
      ];
      const reports: unknown[] = [];
      const withReport = {
        ...context,
        shellSandbox: true,
        // Auto keeps an `unsandboxed: true` call on the sandbox-first path (shellTools.ts `leavesSandbox`),
        // and only that path records the `full` plan the run reads to report `unsandboxedRequested`.
        approvalMode: 'auto' as const,
        reportSandboxRun: (report: unknown) => reports.push(report),
      };

      await approvedRun(bashExecute, { command: 'exit 3', unsandboxed: true }, withReport);
      await approvedRun(bashExecute, { command: 'true' }, withReport);

      expect(reports[0]).toMatchObject({
        exitCode: 3,
        denialCount: 2,
        blockingDenialCount: 1,
        unsandboxedRequested: true,
        keyHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
      expect((reports[0] as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(0);
      expect(reports[1]).toMatchObject({ exitCode: 0, unsandboxedRequested: false });
    }
  );
});

describe.skipIf(process.platform === 'win32')('the failure note of a sandboxed bash_execute', () => {
  it('names what the sandbox denied, waiting for a report when the output reads like a denial', async () => {
    watch.denials = [{ operation: 'file-write-create', target: '/elsewhere/out.txt' }];

    const result = await run("echo 'out.txt: Operation not permitted' >&2; exit 1");

    expect(watch.finish).toHaveBeenCalledWith({
      waitMs: 250,
      untilDenial: true,
      untilMarker: true,
      onLate: expect.any(Function),
    });
    expect(result).toContain('- file-write-create /elsewhere/out.txt');
    expect(result).toContain('unsandboxed: true');
    expect(watch.release).toHaveBeenCalled();
  });

  it('adds nothing to a failure the sandbox did not cause, after a short wait', async () => {
    watch.denials = [];

    const result = await run("echo 'No package found' >&2; exit 1");

    expect(watch.finish).toHaveBeenCalledWith({ waitMs: 25, untilMarker: true, onLate: expect.any(Function) });
    expect(result).not.toContain('sandbox');
    expect(watch.release).toHaveBeenCalled();
  });

  it('does not wait on a success', async () => {
    watch.denials = [];

    expect(await run('echo ok')).not.toContain('sandbox');
    expect(watch.finish).toHaveBeenCalledWith({ waitMs: 0, onLate: expect.any(Function) });
  });

  it('records the blocking denials of a failed run for the chat, and not the harmless ones', async () => {
    const harmless = { operation: 'file-write-create', target: `${homedir()}/.cache/turbo/x` };
    const blocked = "echo 'blocked' >&2; exit 2";
    const harmlessOnly = "echo 'harmless' >&2; exit 2";
    watch.denials = [{ operation: 'file-write-create', target: '/elsewhere/a' }, harmless];
    await run(blocked);
    watch.denials = [harmless];
    await run(harmlessOnly);

    expect(sandboxDenialRecord.wasDeniedRecently('s1', blocked, root)).toBe(true);
    expect(sandboxDenialRecord.wasDeniedRecently('s2', blocked, root)).toBe(false);
    expect(sandboxDenialRecord.wasDeniedRecently('s1', harmlessOnly, root)).toBe(false);
  });

  it('records a late blocking denial and owes the chat a note naming the command', async () => {
    const command = "echo 'late' >&2; exit 4";
    watch.denials = [];
    await run(command);
    const { onLate } = watch.finish.mock.calls[0]?.[0] as FinishOptions;
    onLate?.({ operation: 'file-write-create', target: `${homedir()}/.cache/turbo/y` });
    expect(sandboxDenialRecord.takeLateNotes('s1')).toBeNull();

    onLate?.({ operation: 'file-write-create', target: '/elsewhere/late' });

    expect(sandboxDenialRecord.wasDeniedRecently('s1', command, root)).toBe(true);
    const notes = sandboxDenialRecord.takeLateNotes('s1');
    expect(notes).toContain(command);
    expect(notes).toContain('file-write-create /elsewhere/late');
  });

  it('falls back to reading the output when the denials are unknown', async () => {
    watch.denials = null;

    const result = await run("echo 'x: Operation not permitted' >&2; exit 1");

    expect(result).toContain('may be what stopped it');
  });
});

describe.skipIf(process.platform === 'win32')('a sandboxed bash_execute moved to the background', () => {
  it('records its denials when it ends, so a retry outside the sandbox qualifies', async () => {
    const command = 'sleep 0.3; exit 0';
    const background = new BackgroundProcessRegistry({ output: () => undefined, status: () => undefined });
    const foreground = new ForegroundCommandRegistry();
    const moving = { ...context, sessionId: 's-move', callId: 'c-move', background, foreground };
    watch.denials = [{ operation: 'file-write-create', target: '/elsewhere/out.txt' }];

    try {
      const pending = approvedRun(bashExecute, { command }, moving);
      const offered = await vi.waitFor(
        () => {
          const result = foreground.moveToBackground('s-move', 'c-move');
          if (!result.ok) throw new Error('not offered yet');
          return result;
        },
        { timeout: 8_000, interval: 20 }
      );
      expect(offered.ok).toBe(true);
      expect(await pending).toContain('moved this command to the background');
      // The call has returned, and the run has not ended: nothing is known yet.
      expect(sandboxDenialRecord.wasDeniedRecently('s-move', command, root)).toBe(false);
      expect(watch.release).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(sandboxDenialRecord.wasDeniedRecently('s-move', command, root)).toBe(true), {
        timeout: 8_000,
      });
      expect(watch.release).toHaveBeenCalled();
    } finally {
      await background.shutdown();
      background.shutdownSync();
    }
  }, 30_000);
});
