import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execProcess } from './exec';

const node = process.execPath;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A child that starts a long-lived grandchild, writes the grandchild's pid to `pidFile`, then waits. */
function parentOfGrandchild(pidFile: string): string {
  return [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    `writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
}

async function grandchildPid(pidFile: string): Promise<number> {
  return vi.waitFor(
    async () => {
      const pid = Number(await readFile(pidFile, 'utf8'));
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('no pid yet');
      return pid;
    },
    { timeout: 10_000, interval: 50 }
  );
}

describe('execProcess', () => {
  it('returns output and a zero code', async () => {
    const result = await execProcess(node, ['-e', 'process.stdout.write("hi")'], { timeoutMs: 10_000 });
    expect(result).toEqual({ stdout: 'hi', stderr: '', code: 0 });
  });

  it('reports a non-zero exit as a code with its stderr, not a rejection', async () => {
    const result = await execProcess(node, ['-e', 'process.stderr.write("bad"); process.exit(3)'], {
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ stderr: 'bad', code: 3 });
  });

  it('rejects a program that is not there', async () => {
    await expect(execProcess('b4m-no-such-program', [], { timeoutMs: 10_000 })).rejects.toThrow();
  });

  it('rejects once the timeout kills the process', async () => {
    await expect(execProcess(node, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 100 })).rejects.toThrow(
      /timed out/
    );
  });

  it('rejects at once when the signal is already aborted', async () => {
    await expect(
      execProcess(node, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 10_000, signal: AbortSignal.abort() })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.skipIf(process.platform === 'win32')(
    'kills the whole process group on abort, grandchildren included',
    async () => {
      const pidFile = join(await mkdtemp(join(tmpdir(), 'b4m-exec-')), 'grandchild.pid');
      const controller = new AbortController();
      const running = execProcess(node, ['-e', parentOfGrandchild(pidFile)], {
        timeoutMs: 30_000,
        signal: controller.signal,
      });
      const pid = await grandchildPid(pidFile);
      try {
        controller.abort();

        await expect(running).rejects.toMatchObject({ name: 'AbortError' });
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 10_000, interval: 50 });
      } finally {
        if (isAlive(pid)) process.kill(pid, 'SIGKILL');
      }
    },
    20_000
  );

  it.skipIf(process.platform === 'win32')(
    'kills the whole process group on timeout',
    async () => {
      const pidFile = join(await mkdtemp(join(tmpdir(), 'b4m-exec-')), 'grandchild.pid');
      const running = execProcess(node, ['-e', parentOfGrandchild(pidFile)], { timeoutMs: 1_500 });
      const settled = running.catch((error: unknown) => error);
      const pid = await grandchildPid(pidFile);
      try {
        expect(await settled).toBeInstanceOf(Error);
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 10_000, interval: 50 });
      } finally {
        if (isAlive(pid)) process.kill(pid, 'SIGKILL');
      }
    },
    20_000
  );
});
