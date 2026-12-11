import { delimiter, isAbsolute } from 'node:path';

export type ExecFn = (
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
) => Promise<{ stdout: string; stderr: string; code: number }>;

/** Pinned so a render today is a render next month; bump deliberately and re-run the toolchain tests. */
export const HYPERFRAMES_VERSION = '0.10.15';
const MIN_NODE_MAJOR = 22;
const PROBE_TIMEOUT_MS = 15_000;
const DOCTOR_TIMEOUT_MS = 180_000;

export type ToolchainReport = { ok: true; node: string; ffmpeg: string } | { ok: false; problems: string[] };

interface DoctorCheck {
  name?: unknown;
  ok?: unknown;
  optional?: unknown;
  detail?: unknown;
}

/** `npx` arguments for one pinned Hyperframes subcommand. */
export function hyperframesArgs(subcommand: string[]): string[] {
  return ['-y', `hyperframes@${HYPERFRAMES_VERSION}`, ...subcommand];
}

export class Toolchain {
  private ready: Promise<ToolchainReport> | undefined;

  constructor(
    private readonly exec: ExecFn,
    private readonly userPath: () => string
  ) {}

  /** Environment for every toolchain process: the user's PATH, not the app's stripped one. */
  env(): NodeJS.ProcessEnv {
    // A relative entry ('' and '.' included) would resolve against the process cwd, which can hold agent-authored files.
    const entries = this.userPath()
      .split(delimiter)
      .filter(entry => isAbsolute(entry));
    return { ...process.env, PATH: entries.join(delimiter) };
  }

  /** The exact command lines a run is approved to execute. */
  invocations(): string[] {
    return [
      `npx ${hyperframesArgs(['doctor', '--json']).join(' ')}`,
      `npx ${hyperframesArgs(['check', '--json']).join(' ')}`,
      `npx ${hyperframesArgs(['render']).join(' ')}`,
      'ffprobe',
      'ffmpeg',
      // What marketing_candidates runs (candidates.ts), as git arguments, never through a shell.
      'git fetch origin <default branch>',
      'git log --first-parent origin/<default branch>',
      'git show --stat <commit>',
    ];
  }

  /**
   * Checks the prerequisites once per app run. Only a passing report is remembered: a user who installs a missing
   * tool should not have to restart the app to get past the setup error.
   */
  async preflight(signal?: AbortSignal): Promise<ToolchainReport> {
    if (this.ready !== undefined) return this.ready;
    const report = await this.check(signal);
    if (report.ok) this.ready = Promise.resolve(report);
    return report;
  }

  private async probe(file: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
    try {
      const result = await this.exec(file, args, { env: this.env(), timeoutMs: PROBE_TIMEOUT_MS, signal });
      return result.code === 0 ? result.stdout.trim() : undefined;
    } catch {
      // Not on PATH (ENOENT) and not runnable are the same answer: it is missing.
      return undefined;
    }
  }

  private async check(signal?: AbortSignal): Promise<ToolchainReport> {
    const problems: string[] = [];
    const nodeVersion = await this.probe('node', ['--version'], signal);
    const major = nodeVersion === undefined ? NaN : Number.parseInt(nodeVersion.replace(/^v/, ''), 10);
    if (nodeVersion === undefined) {
      problems.push(`Node.js ${MIN_NODE_MAJOR} or newer is not on your PATH. Install it: https://nodejs.org`);
    } else if (!(major >= MIN_NODE_MAJOR)) {
      problems.push(
        `Node.js ${nodeVersion} is too old; version ${MIN_NODE_MAJOR} or newer is needed. Install it: https://nodejs.org`
      );
    }
    if ((await this.probe('npx', ['--version'], signal)) === undefined) {
      problems.push('npx is not on your PATH. It ships with Node.js: https://nodejs.org');
    }
    const ffmpegOutput = await this.probe('ffmpeg', ['-version'], signal);
    if (ffmpegOutput === undefined) problems.push('ffmpeg is not on your PATH. Install ffmpeg: brew install ffmpeg');
    if ((await this.probe('ffprobe', ['-version'], signal)) === undefined) {
      problems.push('ffprobe is not on your PATH. It ships with ffmpeg. Install ffmpeg: brew install ffmpeg');
    }
    if (problems.length > 0 || nodeVersion === undefined || ffmpegOutput === undefined) return { ok: false, problems };

    const doctorProblems = await this.doctor(signal);
    if (doctorProblems.length > 0) return { ok: false, problems: doctorProblems };
    return { ok: true, node: nodeVersion, ffmpeg: ffmpegOutput.split('\n')[0] ?? ffmpegOutput };
  }

  private async doctor(signal?: AbortSignal): Promise<string[]> {
    const fix = 'Run `npx -y hyperframes@' + HYPERFRAMES_VERSION + ' doctor` in a terminal for details.';
    try {
      const result = await this.exec('npx', hyperframesArgs(['doctor', '--json']), {
        env: this.env(),
        timeoutMs: DOCTOR_TIMEOUT_MS,
        signal,
      });
      const parsed: unknown = JSON.parse(result.stdout);
      if (typeof parsed !== 'object' || parsed === null) throw new Error('unexpected output');
      if ('ok' in parsed && parsed.ok === true) return [];
      const checks: unknown = 'checks' in parsed ? parsed.checks : [];
      const failed = (Array.isArray(checks) ? (checks as DoctorCheck[]) : []).filter(
        check => check.ok === false && check.optional !== true
      );
      if (failed.length === 0) return [`The video toolchain check failed. ${fix}`];
      return failed.map(check => `Video toolchain problem: ${String(check.name)} (${String(check.detail)}). ${fix}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return [`The video toolchain check could not run (${reason}). ${fix}`];
    }
  }
}
