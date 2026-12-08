import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { STDERR_TAIL_LENGTH, type ProcessSpec } from '../processTransport';

export type RemoteScriptOptions = {
  /** Each complete line the script prints on stdout, as it arrives. */
  onLine?(line: string): void;
  /** After each chunk reaches ssh's stdin, in bytes: of the payload when there is one, else of the script. */
  onSent?(sentBytes: number, totalBytes: number): void;
  /** Kills the run after this long, in ms. */
  timeoutMs: number;
  /**
   * A file whose raw bytes follow the script on stdin, streamed rather than read whole; `bytes` is
   * its size. They are written only once the script prints the line `readyLine`, so the shell has
   * parsed the whole script before any of them reach its stdin: sh may read stdin ahead of the
   * line it runs (dash does, in buffer-sized reads), and bytes in the pipe then would be lost to
   * the script's own reader. The script must read them itself (runtimeInstallScript.ts).
   */
  payload?: { path: string; bytes: number; readyLine: string };
  /**
   * Kills the run when no byte has been written to it or read from it for this long, in ms. With a
   * payload it covers only the copy: once the payload is sent, only `timeoutMs` applies.
   */
  stallMs?: number;
  /** Kills the run when aborted; the result then reads as the kill's exit, and the caller checks the signal. */
  signal?: AbortSignal;
};

export type RemoteScriptResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Every stdout line, in order. */
  lines: string[];
  stderrTail: string;
  /** Killed by `timeoutMs` or `stallMs`; `stalled` says which. */
  timedOut: boolean;
  stalled: boolean;
};

/** How much of the script is written to ssh before waiting for it to drain, in bytes. */
const CHUNK_BYTES = 64 * 1024;
/** After the process exits, how long its stdout and stderr may take to drain, in ms (see processTransport.ts). */
const DRAIN_AFTER_EXIT_MS = 250;
const KILL_GRACE_MS = 2_000;

/**
 * Runs `script` through `spec` (`ssh <alias> -- sh -s`, or `sh -s` in tests) by writing it to
 * stdin, and resolves when the process ends, whatever its exit. Rejects only when the process
 * cannot be started.
 */
export function runRemoteScript(
  spec: ProcessSpec,
  script: string,
  options: RemoteScriptOptions
): Promise<RemoteScriptResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, [...spec.args], {
      env: spec.env,
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const lines: string[] = [];
    let partial = '';
    let stderrTail = '';
    let timedOut = false;
    let stalled = false;
    let settled = false;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let stallOver = false;
    let markReady: (ready: boolean) => void = () => undefined;
    const ready = new Promise<boolean>(resolve => {
      markReady = resolve;
    });

    const stop = () => {
      if (exited || killTimer) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      killTimer.unref();
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    const { stallMs } = options;
    /** Restarts the stall clock; called for every byte written or read. */
    const alive = () => {
      if (stallMs === undefined || exited || stallOver) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timedOut = true;
        stalled = true;
        stop();
      }, stallMs);
    };
    alive();
    // A signal aborted before the spawn fires no event, so it is checked here too.
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });

    const takeLine = (line: string) => {
      if (line === options.payload?.readyLine) markReady(true);
      lines.push(line);
      options.onLine?.(line);
    };

    const settle = () => {
      if (settled || !exited) return;
      settled = true;
      options.signal?.removeEventListener('abort', stop);
      clearTimeout(timeout);
      clearTimeout(drainTimer);
      clearTimeout(killTimer);
      clearTimeout(stallTimer);
      if (partial !== '') takeLine(partial);
      resolve({ code: exited.code, signal: exited.signal, lines, stderrTail, timedOut, stalled });
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      alive();
      const parts = (partial + chunk).split(/\r?\n/);
      partial = parts.pop() ?? '';
      for (const line of parts) takeLine(line);
    });
    child.stderr.on('data', (chunk: string) => {
      alive();
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LENGTH);
    });
    // A script cut short by the process ending fails with EPIPE; the exit says why.
    child.stdin.on('error', () => undefined);

    child.once('error', error => {
      if (exited || settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', stop);
      clearTimeout(timeout);
      clearTimeout(stallTimer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      exited = { code, signal };
      markReady(false);
      clearTimeout(stallTimer);
      drainTimer = setTimeout(settle, DRAIN_AFTER_EXIT_MS);
    });
    child.once('close', settle);

    child.once('spawn', () => {
      const payloadSent = () => {
        stallOver = true;
        clearTimeout(stallTimer);
      };
      writeInput(child.stdin, script, options.payload, ready, options.onSent, alive, payloadSent).catch(
        (error: unknown) => {
          // The payload could not be read: end the run rather than let the script take a short upload.
          const reason = error instanceof Error ? error.message : String(error);
          stderrTail = `${stderrTail}\nDesktop could not read ${options.payload?.path}: ${reason}`.slice(
            -STDERR_TAIL_LENGTH
          );
          stop();
        }
      );
    });
  });
}

/** Writes `bytes` to stdin, waiting for it to drain; false once stdin has closed. */
async function write(stdin: NodeJS.WritableStream, bytes: Buffer): Promise<boolean> {
  if (stdin.write(bytes)) return true;
  return new Promise<boolean>(resolve => {
    const onDrain = () => {
      stdin.off('close', onClose);
      resolve(true);
    };
    const onClose = () => {
      stdin.off('drain', onDrain);
      resolve(false);
    };
    stdin.once('drain', onDrain);
    stdin.once('close', onClose);
  });
}

/**
 * Writes the script, then, once `ready` says the script asked for it, the payload if there is one,
 * in chunks, and ends stdin. `payloadSent` runs once the whole payload is written.
 */
async function writeInput(
  stdin: NodeJS.WritableStream,
  script: string,
  payload: RemoteScriptOptions['payload'],
  ready: Promise<boolean>,
  onSent: RemoteScriptOptions['onSent'],
  alive: () => void,
  payloadSent: () => void
): Promise<void> {
  const bytes = Buffer.from(script, 'utf8');
  for (let sent = 0; sent < bytes.length;) {
    const chunk = bytes.subarray(sent, sent + CHUNK_BYTES);
    const flowing = await write(stdin, chunk);
    sent += chunk.length;
    alive();
    if (!payload) onSent?.(sent, bytes.length);
    if (!flowing) return;
  }
  if (payload) {
    if (!(await ready)) return;
    let sent = 0;
    for await (const chunk of createReadStream(payload.path, { highWaterMark: CHUNK_BYTES })) {
      const buffer = chunk as Buffer;
      const flowing = await write(stdin, buffer);
      sent += buffer.length;
      alive();
      onSent?.(sent, payload.bytes);
      if (!flowing) return;
    }
    payloadSent();
  }
  stdin.end();
}
