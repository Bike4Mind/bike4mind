import { mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { syncRunAssets } from './starter';
import {
  assertStillFormat,
  isStillComposition,
  pngSize,
  readStillLayout,
  snapshotFileName,
  STILL_SIZE,
  stillFrameTimes,
  type StillAspect,
  type StillFormat,
} from './stills';
import { hyperframesArgs, type ExecFn, type Toolchain } from './toolchain';
import { ffprobeDurationMs } from './voice';
import { checkVoiceCoverage } from './voiceCoverage';

export type RenderAspect = '9:16' | '16:9';

const FILE_STEM: Record<RenderAspect, string> = { '9:16': '9x16', '16:9': '16x9' };
/** The cut must be 15-25 s; the extra 500 ms covers encoder rounding. */
const MIN_DURATION_MS = 15_000;
const MAX_DURATION_MS = 25_500;
/** Sized for ~12 MB at 25 s (about 3.8 Mbit/s all in, audio included), so the file fits the upload cap. */
const VIDEO_BITRATE = '3500k';
const CHECK_TIMEOUT_MS = 300_000;
const RENDER_TIMEOUT_MS = 600_000;
const SNAPSHOT_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 60_000;
const ISSUE_LIMIT = 20;
const STDERR_TAIL_LINES = 40;
const STDERR_TAIL_CHARS = 2000;
const CHECK_SECTIONS = ['lint', 'runtime', 'layout', 'motion', 'contrast', 'craft', 'audio'] as const;

export interface CheckCompositionInput {
  /** Must resolve inside `runFolder`. */
  compositionDir: string;
  runFolder: string;
  signal: AbortSignal;
}

export interface RenderCutInput extends CheckCompositionInput {
  aspect: RenderAspect;
  /** Runs once the check has passed, right before the render starts; a throw stops the render. */
  beforeRender?: () => void;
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

/** The real run folder and composition directory, refused unless the second is strictly inside the first. */
async function containedPaths(input: CheckCompositionInput): Promise<{ root: string; compositionDir: string }> {
  const root = await realpath(input.runFolder);
  const compositionDir = await realpath(input.compositionDir);
  if (!isInside(root, compositionDir) || compositionDir === root) {
    throw new Error('Refused: the composition directory is not inside the run folder.');
  }
  return { root, compositionDir };
}

async function runHyperframesCheck(
  toolchain: Toolchain,
  exec: ExecFn,
  root: string,
  compositionDir: string,
  signal: AbortSignal
): Promise<void> {
  await syncRunAssets(root, compositionDir);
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
}

async function readComposition(compositionDir: string): Promise<string> {
  return readFile(join(compositionDir, 'index.html'), 'utf8');
}

/**
 * syncRunAssets, then the narration gate (voiceCoverage.ts), then `hyperframes check`; the gate is cheaper.
 * A still composition (stills.ts) has no narration, so it gets its layout checked in place of the gate.
 */
async function runCheck(
  toolchain: Toolchain,
  exec: ExecFn,
  root: string,
  compositionDir: string,
  signal: AbortSignal
): Promise<void> {
  await syncRunAssets(root, compositionDir);
  const html = await readComposition(compositionDir);
  if (isStillComposition(html)) readStillLayout(html);
  else await checkVoiceCoverage(compositionDir, ffprobeDurationMs(toolchain, exec), signal);
  await runHyperframesCheck(toolchain, exec, root, compositionDir, signal);
}

/**
 * Copies the run's assets into the composition (see syncRunAssets), refuses it unless the narration covers the
 * video (checkVoiceCoverage) or, for stills, unless its layout is a still one, and runs `hyperframes check` on
 * it; throws naming the problems. Renders nothing.
 */
export async function checkComposition(
  toolchain: Toolchain,
  exec: ExecFn,
  input: CheckCompositionInput
): Promise<void> {
  const { root, compositionDir } = await containedPaths(input);
  await runCheck(toolchain, exec, root, compositionDir, input.signal);
}

/** `hyperframes check` alone, without the narration gate: for the starters, which ship without a voice. */
export async function checkHyperframesOnly(
  toolchain: Toolchain,
  exec: ExecFn,
  input: CheckCompositionInput
): Promise<void> {
  const { root, compositionDir } = await containedPaths(input);
  await runHyperframesCheck(toolchain, exec, root, compositionDir, input.signal);
}

/**
 * Checks, renders and measures one cut. Paths are fixed under `<runFolder>/out`; only the composition
 * directory comes from the caller and it must live inside the run folder.
 */
export async function renderCut(toolchain: Toolchain, exec: ExecFn, input: RenderCutInput): Promise<RenderedCut> {
  const stem = FILE_STEM[input.aspect];
  if (stem === undefined) throw new Error(`Refused: unknown aspect ${String(input.aspect)}.`);
  const { root, compositionDir } = await containedPaths(input);
  // A still has no narration, so rendering it would skip the voice gate; it is snapshotted instead.
  if (isStillComposition(await readComposition(compositionDir))) {
    throw new Error('Refused: this composition is marked as stills; export it with marketing_snapshot.');
  }
  const outDir = join(root, 'out');
  await mkdir(outDir, { recursive: true });
  const videoPath = join(outDir, `${stem}.mp4`);
  const posterPath = join(outDir, `${stem}.jpg`);
  const { signal } = input;

  await runCheck(toolchain, exec, root, compositionDir, signal);
  input.beforeRender?.();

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

export interface SnapshotStillsInput extends CheckCompositionInput {
  format: StillFormat;
  /** Runs once the check has passed, right before the snapshot starts; a throw stops it. */
  beforeSnapshot?: () => void;
}

export interface SnapshotStill {
  path: string;
  /** 0-based frame position; set on carousel frames only. */
  order?: number;
  width: number;
  height: number;
  bytes: number;
}

export interface SnapshotStills {
  format: StillFormat;
  aspect: StillAspect;
  stills: SnapshotStill[];
}

const STILL_STEM: Record<StillAspect, string> = { '1:1': '1x1', '4:5': '4x5' };

/**
 * Checks a still composition (layout, then `hyperframes check`) and exports one PNG per frame with
 * `hyperframes snapshot`, which captures exact instants and renders no video. Files land in
 * `<runFolder>/out/<format>-<aspect>[-<frame>].png`; only the composition directory comes from the caller.
 */
export async function snapshotStills(
  toolchain: Toolchain,
  exec: ExecFn,
  input: SnapshotStillsInput
): Promise<SnapshotStills> {
  const { root, compositionDir } = await containedPaths(input);
  const layout = readStillLayout(await readComposition(compositionDir));
  assertStillFormat(layout, input.format);
  const { signal } = input;

  await runCheck(toolchain, exec, root, compositionDir, signal);
  input.beforeSnapshot?.();

  const outDir = join(root, 'out');
  const stem = `${input.format}-${STILL_STEM[layout.aspect]}`;
  const scratch = join(outDir, `.snapshot-${stem}`);
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  const times = stillFrameTimes(layout.frames);
  await run(
    exec,
    toolchain,
    'hyperframes snapshot',
    'npx',
    hyperframesArgs([
      'snapshot',
      compositionDir,
      '--at',
      times.join(','),
      '--no-end',
      '--keep',
      '--output',
      scratch,
      '--json',
    ]),
    { cwd: root, timeoutMs: SNAPSHOT_TIMEOUT_MS, signal }
  );

  const expected = STILL_SIZE[layout.aspect];
  const carousel = input.format === 'carousel';
  const stills: SnapshotStill[] = [];
  for (const [index, seconds] of times.entries()) {
    const from = join(scratch, snapshotFileName(seconds));
    const bytes = await readFile(from).catch(() => null);
    if (bytes === null) throw new Error(`hyperframes snapshot wrote no still for ${seconds} s.`);
    const size = pngSize(bytes);
    if (size?.width !== expected.width || size.height !== expected.height) {
      const got = size ? `${size.width}x${size.height}` : 'not a PNG';
      throw new Error(`The still at ${seconds} s is ${got}; it must be ${expected.width}x${expected.height}.`);
    }
    const path = join(outDir, carousel ? `${stem}-${index + 1}.png` : `${stem}.png`);
    await rename(from, path);
    stills.push({ path, ...(carousel ? { order: index } : {}), ...size, bytes: bytes.length });
  }
  await rm(scratch, { recursive: true, force: true });
  return { format: input.format, aspect: layout.aspect, stills };
}
