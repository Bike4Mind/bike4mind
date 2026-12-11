import { spawn, type ChildProcess } from 'node:child_process';
import type { ExecFn } from './toolchain';

/** Output kept per stream; a render's progress output is long and only its tail is ever read. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** How long (ms) a stopped process group gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5_000;

/** Keeps the last MAX_OUTPUT_BYTES of a stream. */
class OutputTail {
  private chunks: Buffer[] = [];
  private bytes = 0;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > MAX_OUTPUT_BYTES && this.chunks.length > 1) {
      this.bytes -= this.chunks.shift()?.length ?? 0;
    }
  }

  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - MAX_OUTPUT_BYTES)).toString('utf8');
  }
}

function abortError(): Error {
  const error = new Error('The process was stopped.');
  error.name = 'AbortError';
  return error;
}

/**
 * Signals the child's whole process group (it leads one on POSIX), so the dev servers, renderers and
 * browsers it started stop with it. A group already gone (ESRCH) is the goal, not an error.
 */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals, leadsGroup: boolean): void {
  const { pid } = child;
  if (pid === undefined) return;
  try {
    if (leadsGroup) process.kill(-pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return;
    // EPERM and the like: at least the direct child can still be told.
    child.kill(signal);
  }
}

/**
 * The marketing toolchain's process runner: no shell, a hard timeout, and a non-zero exit reported
 * as `code` rather than thrown, so callers read stderr. A program that cannot start (not on PATH)
 * rejects, which Toolchain treats as missing. A timeout or abort stops the child's whole process
 * group: SIGTERM, then SIGKILL after KILL_GRACE_MS.
 */
export const execProcess: ExecFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(abortError());
    // Windows has no process groups to signal, and `detached` there opens a console window.
    const leadsGroup = process.platform !== 'win32';
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      detached: leadsGroup,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = new OutputTail();
    const stderr = new OutputTail();
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    let settled = false;
    let stopReason: Error | undefined;
    const stop = (reason: Error) => {
      if (stopReason || settled) return;
      stopReason = reason;
      signalGroup(child, 'SIGTERM', leadsGroup);
      // Kept armed past the leader's exit: what it started may still be shutting down, or ignoring SIGTERM.
      setTimeout(() => signalGroup(child, 'SIGKILL', leadsGroup), KILL_GRACE_MS).unref();
    };
    const timer = setTimeout(
      () => stop(new Error(`${file} timed out after ${options.timeoutMs} ms and was stopped.`)),
      options.timeoutMs
    );
    const onAbort = () => stop(abortError());
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      outcome();
    };
    // Never started (not on PATH, bad cwd): nothing to read a result from.
    child.once('error', error => finish(() => reject(error)));
    child.once('close', (code, signal) =>
      finish(() => {
        if (stopReason) return reject(stopReason);
        if (typeof code === 'number') return resolve({ stdout: stdout.text(), stderr: stderr.text(), code });
        reject(new Error(`${file} was ended by ${signal ?? 'an unknown signal'}.`));
      })
    );
  });
