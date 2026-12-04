import { execFile } from 'node:child_process';
import type { ExecFn } from './toolchain';

/** Output kept per stream; a render's progress output is long and only its tail is ever read. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * The marketing toolchain's process runner: no shell, a hard timeout, and a non-zero exit reported
 * as `code` rather than thrown, so callers read stderr. A program that cannot start (not on PATH)
 * rejects, which Toolchain treats as missing.
 */
export const execProcess: ExecFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr, code: 0 });
        if (typeof error.code === 'number') return resolve({ stdout, stderr, code: error.code });
        // Killed by the timeout or the signal, or never started: nothing to read a result from.
        reject(error);
      }
    );
  });
