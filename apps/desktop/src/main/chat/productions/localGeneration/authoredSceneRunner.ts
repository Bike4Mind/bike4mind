import { copyFile, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  SCENE_ASSETS_DIR,
  SCENE_GSAP_FILE,
  buildAuthoredHtml,
  sceneProblems,
  type AuthoredScene,
  type SceneLook,
} from './authoredScene';
import { HYPERFRAMES_NOT_INSTALLED, HyperframesExitError, findHyperframes, runHyperframes } from './hyperframesCli';
import type { LocalGeneratorAvailability } from './LocalGenerator';
import { writeOfflineLaunch } from './offlineLaunch';
import { SCENE_FPS } from './sceneTemplates';

/**
 * Checks, photographs and renders one scene the director wrote. The composition folder is rebuilt for every run from
 * the page our code writes and the files our code copies, and each command runs through offlineLaunch.ts.
 */

export interface SceneAsset {
  /** File name inside the scene's assets folder. */
  name: string;
  /** A file the caller already confirmed may be used. */
  path: string;
}

export interface AuthoredShot {
  scene: AuthoredScene;
  sharedCss: string;
  assets: readonly SceneAsset[];
  size: { width: number; height: number };
  durationSeconds: number;
  /** The output shape being drawn, which the scene's styles and script can read; a contact sheet has none. */
  aspectRatio?: string;
  /** The bottom of the frame its captions cover. */
  captionFraction?: number;
  look?: SceneLook;
}

export interface SceneFrame {
  atSeconds: number;
  png: Buffer;
}

export interface SceneReview {
  /** What must change before the scene can be used; empty when it passed. */
  errors: string[];
  warnings: string[];
  frames: SceneFrame[];
}

export interface AuthoredSceneRunner {
  probe(): Promise<LocalGeneratorAvailability>;
  review(shot: AuthoredShot, workDir: string, signal: AbortSignal): Promise<SceneReview>;
  frame(shot: AuthoredShot, workDir: string, atSeconds: number, signal: AbortSignal): Promise<Buffer>;
  /** The path of the rendered MP4, inside `workDir`. */
  render(shot: AuthoredShot, workDir: string, signal: AbortSignal): Promise<string>;
}

export interface AuthoredSceneRunnerDeps {
  find: typeof findHyperframes;
  run: typeof runHyperframes;
  platform?: NodeJS.Platform;
}

const ASSET_NAME = /^[\w-][\w.-]{0,100}\.(png|jpe?g|webp|svg|woff2?|ttf|otf)$/i;
/** Fractions of the shot: its entrance, two moments of the action and the end the next shot cuts from. */
const REVIEW_FRACTIONS = [0.12, 0.4, 0.68, 0.94];
const CHECK_TIMEOUT_MS = 120_000;
const BROWSER_PATH_TIMEOUT_MS = 30_000;
const FINDINGS_MAX = 8;
const FINDING_MAX_CHARS = 400;

// Findings about a whole film, its editing timeline or rendering elsewhere, none of which apply to one local shot.
const NOT_ABOUT_A_SHOT =
  /has no sound|only names a font installed|film's last line|timeline shows one row|timelines easier to read/i;

// Findings about the look's own code, which the director did not write and cannot change.
const ABOUT_THE_LOOK = /composition file has \d+ lines|paints the element behind its nearest stacking context/i;

interface Finding {
  code?: string;
  severity?: string;
  message?: string;
  selector?: string;
  time?: number;
  fixHint?: string;
}

function describe(finding: Finding): string {
  const selector = finding.selector && !finding.selector.startsWith('[data-composition-id') ? finding.selector : '';
  const where = selector ? `${selector}${finding.time ? ` at ${finding.time}s` : ''}: ` : '';
  return `${where}${finding.message ?? ''}${finding.fixHint ? ` ${finding.fixHint}` : ''}`.slice(0, FINDING_MAX_CHARS);
}

interface LookTiming {
  handoverSeconds: number;
  durationSeconds: number;
}

/** Words are measured against the look's transition while it crosses them, which says nothing about the scene itself. */
const isCrossed = ({ code, time }: Finding, { handoverSeconds, durationSeconds }: LookTiming): boolean =>
  code === 'contrast_aa_failure' &&
  time !== undefined &&
  (time < handoverSeconds || time > durationSeconds - handoverSeconds);

/** The findings of a `check --json` report; `runs` is false when the page itself is broken. */
export function readCheckReport(
  stdout: string,
  look?: LookTiming
): { errors: string[]; warnings: string[]; runs: boolean } {
  let report: Record<string, { findings?: Finding[] } | undefined>;
  try {
    report = JSON.parse(stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1)) as typeof report;
  } catch {
    throw new Error('HyperFrames gave no report for the scene.');
  }
  const severityOf = (finding: Finding) => (look && isCrossed(finding, look) ? 'warning' : finding.severity);
  const of = (severity: string, sections: readonly string[]) => [
    ...new Set(
      sections
        .flatMap(section => report[section]?.findings ?? [])
        .filter(finding => severityOf(finding) === severity && !NOT_ABOUT_A_SHOT.test(finding.message ?? ''))
        .filter(finding => !look || !ABOUT_THE_LOOK.test(finding.message ?? ''))
        .map(describe)
    ),
  ];
  const all = ['lint', 'runtime', 'layout', 'motion', 'contrast', 'craft'];
  return {
    errors: of('error', all).slice(0, FINDINGS_MAX),
    warnings: of('warning', all).slice(0, FINDINGS_MAX),
    runs: of('error', ['lint', 'runtime']).length === 0,
  };
}

function shotProblems(shot: AuthoredShot): string[] {
  const names = shot.assets.map(asset => asset.name);
  const refused = names.filter(
    (name, index) => !ASSET_NAME.test(name) || name === SCENE_GSAP_FILE || names.indexOf(name) !== index
  );
  if (refused.length) return refused.map(name => `"${name}" is not a usable asset name.`);
  return sceneProblems(shot.scene, names, shot.sharedCss, shot.look);
}

export function createAuthoredSceneRunner(deps: AuthoredSceneRunnerDeps): AuthoredSceneRunner {
  let tools: Promise<{ chrome: string; gsap: string }> | undefined;

  async function locateTools(): Promise<{ chrome: string; gsap: string }> {
    if ((deps.platform ?? process.platform) === 'win32') {
      throw new Error('Authored scenes are not supported on Windows yet.');
    }
    const cli = await deps.find();
    if (!cli) throw new Error(HYPERFRAMES_NOT_INSTALLED);
    // A copy only npx can resolve does not say where its files are.
    const vendor = join(dirname(await realpath(cli.command)), '..', 'dist', 'vendor', 'npm');
    const versions = cli.args.length ? [] : await readdir(vendor).catch(() => []);
    const version = versions.filter(name => /^gsap@3\.[\d.]+$/.test(name)).sort()[0];
    if (!version) {
      throw new Error('This HyperFrames install has no bundled GSAP (update it with `npm install -g hyperframes`).');
    }
    const { stdout } = await deps.run(['browser', 'path'], {
      cwd: tmpdir(),
      signal: AbortSignal.timeout(BROWSER_PATH_TIMEOUT_MS),
      timeoutMs: BROWSER_PATH_TIMEOUT_MS,
    });
    const chrome = stdout.trim().split('\n').at(-1)?.trim() ?? '';
    if (!chrome || !(await stat(chrome).catch(() => null))?.isFile()) {
      throw new Error('HyperFrames has no browser to render with (run `hyperframes browser ensure`).');
    }
    return { chrome, gsap: join(vendor, version, 'dist', SCENE_GSAP_FILE) };
  }

  const isFile = async (path: string): Promise<boolean> => !!(await stat(path).catch(() => null))?.isFile();

  async function located(): Promise<{ chrome: string; gsap: string }> {
    const known = await tools?.catch(() => undefined);
    // Updating HyperFrames replaces both files while the app runs.
    if (known && !((await isFile(known.chrome)) && (await isFile(known.gsap)))) tools = undefined;
    const looking = (tools ??= locateTools());
    looking.catch(() => {
      if (tools === looking) tools = undefined;
    });
    return looking;
  }

  /** The composition folder and the variables that keep it offline. Validates again, whatever the caller did. */
  async function prepare(shot: AuthoredShot, workDir: string) {
    const problems = shotProblems(shot);
    if (problems.length) throw new Error(problems.join(' '));
    const { chrome, gsap } = await located();
    const dir = join(workDir, 'scene');
    const launch = join(workDir, 'launch');
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(dir, SCENE_ASSETS_DIR), { recursive: true });
    await mkdir(launch, { recursive: true });
    await copyFile(gsap, join(dir, SCENE_ASSETS_DIR, SCENE_GSAP_FILE));
    for (const asset of shot.assets) await copyFile(asset.path, join(dir, SCENE_ASSETS_DIR, asset.name));
    await writeFile(join(dir, 'index.html'), buildAuthoredHtml(shot), 'utf8');
    return { dir, env: await writeOfflineLaunch(launch, chrome) };
  }

  type Prepared = Awaited<ReturnType<typeof prepare>>;

  async function check({ dir, env }: Prepared, { look, durationSeconds }: AuthoredShot, signal: AbortSignal) {
    const timing = look && { handoverSeconds: look.handoverSeconds, durationSeconds };
    const options = { cwd: dir, signal, env, timeoutMs: CHECK_TIMEOUT_MS };
    try {
      return readCheckReport((await deps.run(['check', dir, '--json', '--no-cache'], options)).stdout, timing);
    } catch (error) {
      if (signal.aborted || !(error instanceof HyperframesExitError)) throw error;
      return readCheckReport(error.stdout, timing);
    }
  }

  async function snapshot({ dir, env }: Prepared, workDir: string, times: readonly number[], signal: AbortSignal) {
    const out = join(workDir, 'frames');
    const args = ['snapshot', dir, '--at', times.join(','), '--no-end', '--keep', '--output', out, '--json'];
    const run = async () => {
      await rm(out, { recursive: true, force: true });
      await mkdir(out, { recursive: true });
      await deps.run(args, { cwd: dir, signal, env, timeoutMs: CHECK_TIMEOUT_MS });
    };
    try {
      await run();
    } catch (error) {
      // As for template key frames, a snapshot sometimes exits 1 and then succeeds unchanged.
      if (signal.aborted || !(error instanceof HyperframesExitError)) throw error;
      await run();
    }
    return Promise.all(
      times.map(async atSeconds => ({ atSeconds, png: await readFile(join(out, `at-${atSeconds}s.png`)) }))
    );
  }

  return {
    async probe() {
      try {
        await located();
        return { available: true };
      } catch (error) {
        return { available: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },

    async review(shot, workDir, signal) {
      const problems = shotProblems(shot);
      if (problems.length) return { errors: problems.slice(0, FINDINGS_MAX), warnings: [], frames: [] };
      const prepared = await prepare(shot, workDir);
      const { errors, warnings, runs } = await check(prepared, shot, signal);
      // With a look the opening frame is reviewed too, because it is the shot's still picture.
      const fractions = shot.look ? [0, ...REVIEW_FRACTIONS.slice(1)] : REVIEW_FRACTIONS;
      const times = fractions.map(fraction => Number((shot.durationSeconds * fraction).toFixed(2)));
      return { errors, warnings, frames: runs ? await snapshot(prepared, workDir, times, signal) : [] };
    },

    async frame(shot, workDir, atSeconds, signal) {
      const [frame] = await snapshot(await prepare(shot, workDir), workDir, [atSeconds], signal);
      return frame!.png;
    },

    async render(shot, workDir, signal) {
      const { dir, env } = await prepare(shot, workDir);
      const output = join(workDir, 'clip.mp4');
      await rm(output, { force: true });
      await deps.run(['render', dir, '--output', output, '--fps', String(SCENE_FPS), '--refuse-outside-files'], {
        cwd: dir,
        signal,
        env,
      });
      if (!(await stat(output).catch(() => null))?.size) {
        throw new Error('the render finished without writing a video.');
      }
      return output;
    },
  };
}

export const authoredSceneRunner = createAuthoredSceneRunner({ find: findHyperframes, run: runHyperframes });
