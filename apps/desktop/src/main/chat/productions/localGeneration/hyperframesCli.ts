import { execFile } from 'node:child_process';
import { findOnPath, resolveLoginShellVariables, resolveUserPath } from '../../tools/userPath';

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const NPX_CHECK_TIMEOUT_MS = 30_000;
/** A missing CLI is looked for again after this, so installing one does not need an app restart. */
const NOT_FOUND_RETRY_MS = 5 * 60_000;
const MAX_BUFFER = 16 * 1024 * 1024;
const OUTPUT_TAIL_CHARS = 2_000;

export const HYPERFRAMES_NOT_INSTALLED =
  'The HyperFrames CLI is not installed (install it with `npm install -g hyperframes`).';

export interface HyperframesCommand {
  command: string;
  args: string[];
}

let found: HyperframesCommand | undefined;
let notFoundUntil = 0;
let lookup: Promise<HyperframesCommand | null> | undefined;

function succeeds(file: string, args: string[], path: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile(
      file,
      args,
      { timeout: NPX_CHECK_TIMEOUT_MS, env: { ...process.env, PATH: path }, windowsHide: true },
      error => resolve(!error)
    );
  });
}

async function locate(): Promise<HyperframesCommand | null> {
  const path = await resolveUserPath();
  const direct = await findOnPath('hyperframes', path);
  if (direct) return { command: direct, args: [] };
  const npx = await findOnPath('npx', path);
  // --no-install: only a copy npx can already resolve counts; this never downloads one.
  const viaNpx = ['--no-install', 'hyperframes'];
  if (npx && (await succeeds(npx, [...viaNpx, '--version'], path))) return { command: npx, args: viaNpx };
  return null;
}

/** The HyperFrames CLI on the user's PATH, or one `npx` resolves without installing; null when there is neither. */
export async function findHyperframes(): Promise<{ command: string; args: string[] } | null> {
  if (found) return { command: found.command, args: [...found.args] };
  if (Date.now() < notFoundUntil) return null;
  lookup ??= locate().finally(() => {
    lookup = undefined;
  });
  const result = await lookup;
  if (result) found = result;
  else notFoundUntil = Date.now() + NOT_FOUND_RETRY_MS;
  return result ? { command: result.command, args: [...result.args] } : null;
}

/** Drops the cached lookup, found or missing, so the next findHyperframes looks again. */
export function forgetHyperframes(): void {
  found = undefined;
  notFoundUntil = 0;
}

export function resetHyperframesLookupForTests(): void {
  forgetHyperframes();
  lookup = undefined;
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > OUTPUT_TAIL_CHARS ? trimmed.slice(-OUTPUT_TAIL_CHARS) : trimmed;
}

/** The CLI ran and exited non-zero by itself: not missing, timed out or aborted. */
export class HyperframesExitError extends Error {
  constructor(
    message: string,
    /** All the run printed; `check --json` exits non-zero with its whole report here. */
    readonly stdout = ''
  ) {
    super(message);
  }
}

/** The error a `--json` run printed, else the end of its output. */
function stdoutDetail(stdout: string): string {
  try {
    const report = JSON.parse(stdout) as { error?: unknown; message?: unknown } | null;
    const error = report?.error;
    const nested = typeof error === 'object' && error !== null ? (error as { message?: unknown }).message : error;
    const message = nested ?? report?.message;
    if (typeof message === 'string' && message.trim()) return tail(message);
  } catch {
    // Not JSON: the text itself is the detail.
  }
  return tail(stdout);
}

/** With --json the real error can be on stdout while stderr holds only warnings, so both are kept. */
function failureDetail(stdout: string, stderr: string): string {
  const errors = tail(stderr);
  const output = stdoutDetail(stdout);
  if (!errors || !output || errors.includes(output)) return errors || output;
  return `${errors}\nstdout: ${output}`;
}

/**
 * Runs the HyperFrames CLI with `args` as an argument array (no shell). Rejects when the CLI is missing,
 * exits non-zero, times out or `signal` aborts; an abort rejects with the AbortError execFile raises.
 */
export async function runHyperframes(
  args: string[],
  opts: { cwd: string; signal: AbortSignal; timeoutMs?: number; env?: Record<string, string> }
): Promise<{ stdout: string; stderr: string }> {
  opts.signal.throwIfAborted();
  const cli = await findHyperframes();
  if (!cli) throw new Error(HYPERFRAMES_NOT_INSTALLED);
  // Login-shell variables carry settings like HYPERFRAMES_PYTHON (the venv Kokoro TTS runs in), which a Finder launch never sees.
  const [login, path] = await Promise.all([resolveLoginShellVariables(), resolveUserPath()]);
  return new Promise((resolve, reject) => {
    execFile(
      cli.command,
      [...cli.args, ...args],
      {
        cwd: opts.cwd,
        signal: opts.signal,
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        // SIGTERM, not SIGKILL: the CLI stops the browser and encoder it started when it is asked to.
        killSignal: 'SIGTERM',
        maxBuffer: MAX_BUFFER,
        env: { ...login, ...process.env, PATH: path, ...opts.env },
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr });
        if (opts.signal.aborted) return reject(opts.signal.reason ?? error);
        if (error.code === 'ENOENT') found = undefined;
        const detail = failureDetail(stdout, stderr) || error.message;
        const how =
          error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? 'printed too much output'
            : error.killed
              ? 'timed out'
              : `exited with code ${String(error.code)}`;
        const message = `hyperframes ${args[0] ?? ''} ${how}: ${detail}`;
        const exited = typeof error.code === 'number' && !error.killed;
        reject(exited ? new HyperframesExitError(message, stdout) : new Error(message));
      }
    );
  });
}
