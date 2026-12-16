import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findOnPath, resolveUserPath } from '../../tools/userPath';

const run = promisify(execFile);

/** ms. A still renders in seconds; a first npx run also downloads the CLI and its browser. */
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/** The installed `hyperframes` binary, else `npx hyperframes`; null when neither is on the user's PATH. */
export async function findHyperframes(): Promise<{ command: string; args: string[] } | null> {
  const path = await resolveUserPath();
  const direct = await findOnPath('hyperframes', path);
  if (direct) return { command: direct, args: [] };
  const npx = await findOnPath('npx', path);
  return npx ? { command: npx, args: ['--yes', 'hyperframes'] } : null;
}

export async function runHyperframes(
  args: string[],
  opts: { cwd: string; signal: AbortSignal; timeoutMs?: number }
): Promise<{ stdout: string; stderr: string }> {
  const cli = await findHyperframes();
  if (!cli) throw new Error('The HyperFrames CLI is not available: install Node.js 22 or newer so npx can run it.');
  const { stdout, stderr } = await run(cli.command, [...cli.args, ...args], {
    cwd: opts.cwd,
    signal: opts.signal,
    timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: { ...process.env, PATH: await resolveUserPath() },
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  });
  return { stdout, stderr };
}
