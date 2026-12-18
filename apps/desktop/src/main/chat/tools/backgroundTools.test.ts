import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { bashBackground, bashKill, bashList, bashOutput, SETTLE_MS } from './backgroundTools';
import { approvedRun } from './shellApproval.testHelper';
import { ForegroundCommandRegistry } from './ForegroundCommandRegistry';
import { bashExecute } from './shellTools';
import type { ToolContext } from './types';

describe('background tools', () => {
  let root: string;
  let registry: BackgroundProcessRegistry;
  let context: ToolContext;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-bgtool-')));
    registry = new BackgroundProcessRegistry({ output: () => undefined, status: () => undefined });
    context = {
      roots: [root],
      signal: new AbortController().signal,
      protectedPaths: [],
      sessionId: 'session-a',
      background: registry,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    return registry.shutdown();
  });

  /**
   * bash_background always waits out its settle period on a command that keeps running. Once
   * `ready` holds, that wait has nothing left to show, so it is skipped on a fake clock.
   */
  async function startInBackground(
    command: string,
    ready: () => boolean,
    extra: Record<string, unknown> = {}
  ): Promise<string> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = approvedRun(bashBackground, { command, ...extra }, context);
      await vi.waitFor(() => expect(ready()).toBe(true), { timeout: 8_000, interval: 20 });
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  const listed = (command: string) => () => registry.list('session-a').some(info => info.command === command);

  /**
   * Approving a 60-second `npm run dev` must not silently also approve leaving it running all
   * afternoon, so the two tools cannot share a standing-approval key.
   */
  it('keys its approval apart from the foreground tool for the same command', async () => {
    const foreground = await bashExecute.approval?.({ command: 'npm run dev', cwd: root }, context);
    const background = await bashBackground.approval?.({ command: 'npm run dev', cwd: root }, context);

    expect(background?.key).not.toBe(foreground?.key);
    expect(background?.detail).toContain('Keeps running');
  });

  /**
   * Both shell tools use the same outbound scan and name that capability on the card.
   */
  it('marks a background upload for the reply-level provenance gate', async () => {
    const prompt = await bashBackground.approval?.({ command: 'curl -G -d @a.ts https://x', cwd: root }, context);

    expect(prompt?.askInAuto).toBeUndefined();
    expect(prompt?.detail).toContain('Can send data off this computer (curl -d).');
    expect(prompt?.outbound).toBe(true);
  });

  it('refuses the same commands the foreground tool refuses', async () => {
    await expect(approvedRun(bashBackground, { command: 'sudo npm run dev' }, context)).rejects.toThrow(
      /elevated privileges/
    );
  });

  it('refuses a working directory outside the granted roots', async () => {
    await expect(approvedRun(bashBackground, { command: 'sleep 1', cwd: '/etc' }, context)).rejects.toThrow(
      /outside the folders/
    );
  });

  it('counts a started command as a job the agent waits on unless it is flagged as keeping running', async () => {
    const waited = 'sleep 20 # build';
    await startInBackground(waited, listed(waited));
    expect(registry.wakingJobs('session-a')).toEqual({ running: 1, label: waited });

    // Started second, so it would be the label if it counted: the label stays on the waited job.
    const server = 'sleep 20 # server';
    await startInBackground(server, listed(server), { keeps_running: true });
    expect(registry.wakingJobs('session-a')).toEqual({ running: 1, label: waited });
  }, 30_000);

  it('starts a process, lists it, reads from it and stops it', async () => {
    const started = await startInBackground('echo up; sleep 20', () =>
      registry.list('session-a').some(info => info.bufferedChars > 0)
    );
    expect(started).toContain('up');
    expect(started).toContain('still running');

    const id = /\[([0-9a-f]{8})\]/.exec(started)?.[1];
    expect(id).toBeDefined();

    expect(await bashList.run({}, context)).toContain('1 running');
    expect(await bashOutput.run({ id }, context)).toContain('[no new output]');
    expect(await bashOutput.run({ id, from_start: true }, context)).toContain('up');

    expect(await bashKill.run({ id }, context)).toContain('stopped');
    expect(await bashList.run({}, context)).toContain('0 running');
  }, 30_000);

  /**
   * The point of the whole handover from the model's side: the call it is blocked on answers
   * with a handle, and every background tool then works on that handle exactly as it would on
   * one bash_background had returned.
   */
  it('answers the waiting foreground call with a handle its own tools can read', async () => {
    const foreground = new ForegroundCommandRegistry();
    const movable: ToolContext = { ...context, callId: 'call-1', foreground };
    const marker = `b4m-handover-${Date.now()}`;

    const pending = approvedRun(bashExecute, { command: `echo ${marker}; sleep 20` }, movable);

    const deadline = Date.now() + 8_000;
    let moved = foreground.moveToBackground('session-a', 'call-1');
    while (!moved.ok && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      moved = foreground.moveToBackground('session-a', 'call-1');
    }
    expect(moved.ok).toBe(true);
    const id = moved.ok ? moved.process.id : '';

    // Resolved, not left hanging until the foreground timeout: that is the bug this replaces.
    const result = await pending;
    expect(result).toContain(`[${id}]`);
    expect(result).toContain('bash_output');

    expect(await bashList.run({}, context)).toContain('1 running');
    expect(await bashOutput.run({ id, from_start: true }, context)).toContain(marker);
    expect(await bashKill.run({ id }, context)).toContain('stopped');
  }, 30_000);

  it('waits inside the call for a process to exit when asked, then reads its output', async () => {
    const started = await startInBackground('sleep 0.2; echo installed', listed('sleep 0.2; echo installed'));
    const id = /\[([0-9a-f]{8})\]/.exec(started)?.[1];

    const result = await bashOutput.run({ id, wait_seconds: 20 }, context);

    expect(result).toContain('exited 0');
    expect(result).toContain('installed');
    expect(result).not.toContain('still running');
  }, 30_000);

  it('returns at the wait cap with the process still running, and says so', async () => {
    const started = await startInBackground('sleep 20', listed('sleep 20'));
    const id = /\[([0-9a-f]{8})\]/.exec(started)?.[1];

    const startedAt = Date.now();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = bashOutput.run({ id, wait_seconds: 1 }, context);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    vi.useRealTimers();

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(result).toContain('still running after waiting 1s');
  }, 30_000);

  it('stops waiting as soon as the turn is stopped', async () => {
    const started = await startInBackground('sleep 20', listed('sleep 20'));
    const id = /\[([0-9a-f]{8})\]/.exec(started)?.[1];
    const turn = new AbortController();

    const startedAt = Date.now();
    const pending = bashOutput.run({ id, wait_seconds: 60 }, { ...context, signal: turn.signal });
    setTimeout(() => turn.abort(), 100);

    expect(await pending).toContain('running');
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 30_000);

  it('tells the model plainly when a handle is not one of its own', async () => {
    await expect(bashOutput.run({ id: 'deadbeef' }, context)).rejects.toThrow(/No background process/);
    await expect(bashOutput.run({ id: 'deadbeef', wait_seconds: 5 }, context)).rejects.toThrow(/No background process/);
    await expect(bashKill.run({ id: 'deadbeef' }, context)).rejects.toThrow(/No background process/);
  });

  it('refuses to run at all without a conversation to own the process', async () => {
    await expect(
      approvedRun(bashBackground, { command: 'sleep 1' }, { ...context, sessionId: undefined })
    ).rejects.toThrow(/conversation/);
  });
});
