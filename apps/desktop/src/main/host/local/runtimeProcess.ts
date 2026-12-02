import { spawn } from 'node:child_process';

/**
 * Starting this computer's pinned Node runtime: the only process the local host path starts. It
 * always runs as an executable path with an argument array, `shell: false`, so no shell parses a
 * command line (spawnGuard.test.ts pins this).
 */

/** In characters; enough for the host program's last messages. */
const STDERR_TAIL = 8 * 1024;

/**
 * The environment a local host process gets: Desktop's own, minus what would make the pinned Node
 * behave unlike itself. NODE_OPTIONS can carry a dev loader or flags Electron accepts and Node does
 * not; ELECTRON_RUN_AS_NODE means nothing to it.
 */
export function runtimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _nodeOptions, ELECTRON_RUN_AS_NODE: _runAsNode, ...rest } = env;
  return rest;
}

export type RuntimeRun = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderrTail: string;
  timedOut: boolean;
};

export type SpawnRuntime = typeof spawn;

/**
 * Runs `runtime` with `args` to completion, killed after `timeoutMs`. Rejects only when the
 * process cannot be started (`error.code` says why: ENOENT, EACCES).
 */
export function runRuntime(
  runtime: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; spawnProcess?: SpawnRuntime; env?: NodeJS.ProcessEnv }
): Promise<RuntimeRun> {
  const spawnProcess = options.spawnProcess ?? spawn;
  return new Promise((resolve, reject) => {
    const child = spawnProcess(runtime, [...args], {
      cwd: options.cwd,
      env: options.env ?? runtimeEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderrTail: stderr, timedOut });
    });
  });
}
