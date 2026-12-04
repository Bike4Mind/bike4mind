import { mkdir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { hyperframesArgs, type ExecFn, type Toolchain } from './toolchain';

export type RenderAspect = '9:16' | '16:9';

const FILE_STEM: Record<RenderAspect, string> = { '9:16': '9x16', '16:9': '16x9' };
/** The cut must be 15-25 s; the extra 500 ms covers encoder rounding. */
const MIN_DURATION_MS = 15_000;
const MAX_DURATION_MS = 25_500;
/** Sized for ~12 MB at 25 s (about 3.8 Mbit/s all in, audio included), so the file fits the upload cap. */
const VIDEO_BITRATE = '3500k';
const CHECK_TIMEOUT_MS = 300_000;
const RENDER_TIMEOUT_MS = 600_000;
const PROBE_TIMEOUT_MS = 60_000;
const ISSUE_LIMIT = 20;
const STDERR_TAIL_LINES = 40;
const STDERR_TAIL_CHARS = 2000;
const CHECK_SECTIONS = ['lint', 'runtime', 'layout', 'motion', 'contrast', 'craft', 'audio'] as const;

export interface RenderCutInput {
  /** Must resolve inside `runFolder`. */
  compositionDir: string;
  runFolder: string;
  aspect: RenderAspect;
  signal: AbortSignal;
}

export interface RenderedCut {
  videoPath: string;
  posterPath: string;
  durationMs: number;
  bytes: number;
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

async function run(
  exec: ExecFn,
  toolchain: Toolchain,
  label: string,
  file: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; signal: AbortSignal }
) {
  const result = await exec(file, args, { ...options, env: toolchain.env() });
  if (result.code !== 0) {
    throw new Error(`${label} failed (exit ${result.code}): ${result.stderr.slice(-STDERR_TAIL_CHARS).trim()}`);
  }
  return result;
}

function errorIssues(stdout: string, stderr: string, code: number): string[] {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    const tail = stderr.split('\n').slice(-STDERR_TAIL_LINES).join('\n').trim();
    const detail = code !== 0 ? ` (exit ${code}): ${tail}` : '';
    throw new Error(`hyperframes check did not return a readable report${detail}`);
  }
  if (typeof report !== 'object' || report === null) throw new Error('hyperframes check did not return a report.');
  const issues: string[] = [];
  for (const section of CHECK_SECTIONS) {
    const value: unknown = (report as Record<string, unknown>)[section];
    if (typeof value !== 'object' || value === null || !('findings' in value) || !Array.isArray(value.findings))
      continue;
    for (const finding of value.findings as unknown[]) {
      if (typeof finding !== 'object' || finding === null) continue;
      const { severity, message } = finding as { severity?: unknown; message?: unknown };
      if (severity === 'error') issues.push(`${section}: ${String(message)}`);
    }
  }
  if (issues.length === 0 && (report as { ok?: unknown }).ok === false) {
    issues.push('the report is not ok but lists no error findings');
  }
  return issues;
}

/**
 * Validates, renders and measures one cut. Paths are fixed under `<runFolder>/out`; only the composition
 * directory comes from the caller and it must live inside the run folder.
 */
export async function renderCut(toolchain: Toolchain, exec: ExecFn, input: RenderCutInput): Promise<RenderedCut> {
  const stem = FILE_STEM[input.aspect];
  if (stem === undefined) throw new Error(`Refused: unknown aspect ${String(input.aspect)}.`);
  const root = await realpath(input.runFolder);
  const compositionDir = await realpath(input.compositionDir);
  if (!isInside(root, compositionDir) || compositionDir === root) {
    throw new Error('Refused: the composition directory is not inside the run folder.');
  }
  const outDir = join(root, 'out');
  await mkdir(outDir, { recursive: true });
  const videoPath = join(outDir, `${stem}.mp4`);
  const posterPath = join(outDir, `${stem}.jpg`);
  const { signal } = input;

  const check = await exec('npx', hyperframesArgs(['check', '--json', compositionDir]), {
    cwd: root,
    env: toolchain.env(),
    timeoutMs: CHECK_TIMEOUT_MS,
    signal,
  });
  const issues = errorIssues(check.stdout, check.stderr, check.code);
  if (issues.length > 0) {
    const shown = issues.slice(0, ISSUE_LIMIT);
    const more = issues.length > shown.length ? ` (and ${issues.length - shown.length} more)` : '';
    throw new Error(`hyperframes check found ${issues.length} error(s)${more}:\n- ${shown.join('\n- ')}`);
  }
  if (check.code !== 0) {
    throw new Error(`hyperframes check failed (exit ${check.code}): ${check.stderr.slice(-STDERR_TAIL_CHARS).trim()}`);
  }

  await run(
    exec,
    toolchain,
    'hyperframes render',
    'npx',
    hyperframesArgs(['render', compositionDir, '--output', videoPath, '--video-bitrate', VIDEO_BITRATE]),
    { cwd: root, timeoutMs: RENDER_TIMEOUT_MS, signal }
  );

  const probe = await run(
    exec,
    toolchain,
    'ffprobe',
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath],
    { timeoutMs: PROBE_TIMEOUT_MS, signal }
  );
  const seconds = Number.parseFloat(probe.stdout.trim());
  if (!Number.isFinite(seconds)) throw new Error('Could not read the rendered cut duration.');
  const durationMs = Math.round(seconds * 1000);
  if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) {
    throw new Error(
      `The ${input.aspect} cut is ${(durationMs / 1000).toFixed(1)} s; it must be between ${MIN_DURATION_MS / 1000} and 25 s.`
    );
  }

  await run(
    exec,
    toolchain,
    'ffmpeg poster',
    'ffmpeg',
    ['-y', '-ss', '1', '-i', videoPath, '-frames:v', '1', posterPath],
    {
      timeoutMs: PROBE_TIMEOUT_MS,
      signal,
    }
  );

  return { videoPath, posterPath, durationMs, bytes: (await stat(videoPath)).size };
}
