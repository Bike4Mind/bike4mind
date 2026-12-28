import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import type { StudioShot } from '@bike4mind/common';
import { readRegularFile, sniffImageMime } from '../../media/imageFile';
import { DEFAULT_SHOT_DURATION_MS } from '../../tools/productionLayout';
import type { ProjectDiscovery } from '../projectDiscovery';
import type { AuthoredScene } from './authoredScene';
import type { AuthoredSceneRunner, AuthoredShot, SceneAsset, SceneReview } from './authoredSceneRunner';
import { captionFraction } from './captionSpace';
import { contactSheet } from './contactSheet';
import { frameSize } from './hyperframesClipGenerator';

/**
 * The scenes the director writes for one production's shots. Made once per turn, which is what the attempt caps count
 * over. A scene is saved only once it passes its check, with the project paths of its assets rather than the files.
 */

export const MAX_SHOT_ATTEMPTS = 4;
/** Over every shot of one turn, so renaming shots does not buy more. */
export const MAX_TURN_ATTEMPTS = 24;
export const MAX_SCENE_ASSETS = 24;
const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const MAX_ASSETS_BYTES = 60 * 1024 * 1024;
/** One of the moments the review showed the director, with the entrances over and the action under way. */
const KEY_FRAME_FRACTION = 0.68;

const SHEET_COLUMNS = 6;
/** px. Narrower sheets when there are several, so the frames of every shape together stay cheap to send. */
const SHARED_SHEET_WIDTH = 1152;
const MAX_ERRORS = 16;
const MAX_WARNINGS = 8;

const RASTER = /^\.(png|jpe?g|webp)$/;
const USABLE = /^\.(png|jpe?g|webp|svg|woff2?|ttf|otf)$/;

export interface SceneAssetRequest {
  /** Folder-relative path of a listed project file. */
  path: string;
  /** Its name inside the scene's assets folder. */
  name: string;
}

export interface SceneSubmission {
  shot: StudioShot;
  /** Every shape the production is made in; the one scene must work in all of them. */
  aspectRatios: readonly string[];
  /** Whether the shot's line is shown as a caption. */
  captions: boolean;
  scene: AuthoredScene;
  /** Styles for every shot from here on; omitted keeps the current ones. */
  sharedCss?: string;
  assets: readonly SceneAssetRequest[];
}

export interface SceneResult {
  /** `capped`: nothing was checked, because the shot or the turn has no attempts left. */
  status: 'saved' | 'rejected' | 'capped';
  errors: string[];
  warnings: string[];
  attemptsLeft: number;
  /** A version that passed earlier is still the one that will be rendered. */
  earlierKept: boolean;
  /** Per aspect ratio, a PNG of the reviewed moments in order. */
  sheets: SceneSheet[];
}

export interface SceneSheet {
  aspectRatio: string;
  png: Buffer;
}

export interface PreparedScene {
  /** PNG of the shot's key frame. */
  frame(signal: AbortSignal): Promise<Buffer>;
  /** The path of the rendered MP4. */
  render(signal: AbortSignal): Promise<string>;
}

export interface SceneAuthoring {
  /** The linked project folder, or null when there is none. */
  project(): Promise<ProjectDiscovery | null>;
  /** One PNG contact sheet of listed image files, numbered from 1 in the order given. */
  look(paths: readonly string[], signal: AbortSignal): Promise<Buffer>;
  /** Checks the scene in every shape as one attempt; `onRatio` hears each as its check starts. */
  submit(
    submission: SceneSubmission,
    signal: AbortSignal,
    onRatio?: (aspectRatio: string) => void
  ): Promise<SceneResult>;
  /** Whether the shot has a saved scene that still fits it and was checked in one of these shapes. */
  has(shot: StudioShot, aspectRatios: readonly string[]): Promise<boolean>;
  /** The shot's saved scene ready to render inside `workDir`, or why a template must be used instead. */
  prepare(shot: StudioShot, aspectRatio: string, workDir: string): Promise<PreparedScene | { reason: string }>;
}

export interface SceneAuthoringDeps {
  runner: AuthoredSceneRunner;
  openProject(): Promise<ProjectDiscovery | null>;
  store: { read(): Promise<string | null>; write(text: string): Promise<void> };
}

interface SavedScene extends AuthoredScene {
  /** As they were when the scene passed, so a later change to the shared styles cannot break it unseen. */
  sharedCss: string;
  assets: SceneAssetRequest[];
  /** The shapes the scene passed in. */
  aspectRatios?: string[];
  /** The one shape of a scene saved before scenes were checked in several. */
  aspectRatio?: string;
  captions?: boolean;
  durationMs: number;
}

interface SavedScenes {
  sharedCss: string;
  scenes: Record<string, SavedScene>;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const durationOf = (shot: StudioShot): number => shot.durationMs ?? DEFAULT_SHOT_DURATION_MS;

/** By prompt, as the storyboard keeps takes: ids are renumbered whenever shots are added or moved. */
const sceneKey = (shot: StudioShot): string =>
  createHash('sha256')
    .update((shot.prompt ?? shot.id).trim().replace(/\s+/g, ' ').toLowerCase())
    .digest('hex')
    .slice(0, 32);

const covers = (saved: SavedScene, aspectRatio: string): boolean =>
  (saved.aspectRatios ?? [saved.aspectRatio]).includes(aspectRatio);

/** The parts of a render that depend on its shape. */
function shapeOf(aspectRatio: string, captions: boolean, shot: StudioShot) {
  const size = frameSize(aspectRatio);
  return { aspectRatio, size, captionFraction: captions ? captionFraction(shot.voiceLine, size) : 0 };
}

/** Each finding once, led by the shapes it was found in when several were checked. */
function byRatio(
  reviews: readonly { aspectRatio: string; review: SceneReview }[],
  kind: 'errors' | 'warnings',
  max: number
): string[] {
  const each = Math.ceil(max / reviews.length);
  const ratios = new Map<string, string[]>();
  for (const { aspectRatio, review } of reviews) {
    for (const text of review[kind].slice(0, each)) ratios.set(text, [...(ratios.get(text) ?? []), aspectRatio]);
  }
  return [...ratios].map(([text, found]) => (reviews.length > 1 ? `${found.join(', ')}: ${text}` : text));
}

/** Why a saved scene cannot be used for the shot as it is now. */
function misfit(saved: SavedScene | undefined, shot: StudioShot, aspectRatio: string): string | undefined {
  if (!saved) return 'no scene was written for this shot.';
  if (saved.durationMs !== durationOf(shot)) return "the shot's length changed after its scene was written.";
  if (!covers(saved, aspectRatio))
    return `the aspect ratio ${aspectRatio} was not selected when its scene was written.`;
  return undefined;
}

function parseScenes(text: string | null): SavedScenes {
  try {
    const parsed = JSON.parse(text ?? '') as Partial<SavedScenes> | null;
    if (parsed && typeof parsed.sharedCss === 'string' && parsed.scenes && typeof parsed.scenes === 'object') {
      return { sharedCss: parsed.sharedCss, scenes: { ...parsed.scenes } };
    }
  } catch {
    // Missing or damaged: the shots are drawn from templates until they are authored again.
  }
  return { sharedCss: '', scenes: {} };
}

async function copyAssets(
  project: ProjectDiscovery,
  wanted: readonly SceneAssetRequest[],
  dir: string
): Promise<SceneAsset[]> {
  if (wanted.length > MAX_SCENE_ASSETS) throw new Error(`one scene takes at most ${MAX_SCENE_ASSETS} assets.`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const copied: SceneAsset[] = [];
  let total = 0;
  for (const { path, name } of wanted) {
    const real = await project.locate(path);
    if (!real) throw new Error(`${path} is not one of the listed project files.`);
    const extension = extname(path).toLowerCase();
    if (!USABLE.test(extension)) throw new Error(`${path} cannot be used in a scene; use an image, SVG or font file.`);
    if (extname(name).toLowerCase() !== extension) throw new Error(`"${name}" must keep the ${extension} of ${path}.`);
    const bytes = await readRegularFile(real, MAX_ASSET_BYTES, {
      tooBig: `${path} is empty or over 20 MB.`,
      changed: `${path} changed while it was read.`,
    });
    if (RASTER.test(extension) && !sniffImageMime(bytes)) throw new Error(`${path} is not an image.`);
    total += bytes.length;
    if (total > MAX_ASSETS_BYTES) throw new Error('the assets of one scene are over 60 MB together.');
    const copy = join(dir, `${copied.length}${extension}`);
    await writeFile(copy, bytes);
    copied.push({ name, path: copy });
  }
  return copied;
}

export function createSceneAuthoring(deps: SceneAuthoringDeps): SceneAuthoring {
  const { runner, store } = deps;
  const attempts = new Map<string, number>();
  let turnAttempts = 0;
  let opened: Promise<ProjectDiscovery | null> | undefined;
  let writes: Promise<unknown> = Promise.resolve();

  const project = (): Promise<ProjectDiscovery | null> => {
    const opening = (opened ??= deps.openProject());
    opening.catch(() => {
      if (opened === opening) opened = undefined;
    });
    return opening;
  };

  const attemptsLeft = (shotId: string): number =>
    Math.max(0, Math.min(MAX_SHOT_ATTEMPTS - (attempts.get(shotId) ?? 0), MAX_TURN_ATTEMPTS - turnAttempts));

  /** One read-change-write at a time, so scenes submitted together do not drop each other. */
  function save(key: string, scene: SavedScene): Promise<void> {
    const saving = writes.then(async () => {
      const { scenes } = parseScenes(await store.read());
      await store.write(JSON.stringify({ sharedCss: scene.sharedCss, scenes: { ...scenes, [key]: scene } }));
    });
    writes = saving.catch(() => undefined);
    return saving;
  }

  async function drawSheet(
    { frames }: SceneReview,
    { aspectRatio, size, captionFraction: captions }: ReturnType<typeof shapeOf>,
    shared: boolean,
    workDir: string,
    signal: AbortSignal
  ): Promise<SceneSheet[]> {
    if (!frames.length) return [];
    const cellAspect = size.width / size.height;
    const items = await Promise.all(
      frames.map(async ({ atSeconds, png }, index) => {
        const path = join(workDir, `review-${index}.png`);
        await writeFile(path, png);
        return { path, label: `${aspectRatio} at ${atSeconds}s` };
      })
    );
    const sheet = contactSheet(items, cellAspect > 1 ? 2 : frames.length, {
      cellAspect,
      captions,
      ...(shared ? { width: SHARED_SHEET_WIDTH } : {}),
    });
    return [{ aspectRatio, png: await runner.frame(sheet, join(workDir, 'sheet'), 0, signal) }];
  }

  return {
    project,

    async look(paths, signal) {
      const folder = await project();
      if (!folder) throw new Error('no project folder is linked.');
      const font = paths.find(path => /\.(woff2?|ttf|otf)$/i.test(path));
      if (font) throw new Error(`${font} is not an image.`);
      const workDir = await mkdtemp(join(tmpdir(), 'b4m-art-'));
      try {
        const wanted = paths.map((path, index) => ({ path, name: `${index}${extname(path)}` }));
        const copies = await copyAssets(folder, wanted, join(workDir, 'files'));
        const items = copies.map((copy, index) => {
          const path = paths[index]!;
          return { path: copy.path, label: `${index + 1} ${basename(dirname(path))}/${basename(path)}` };
        });
        const columns = Math.min(SHEET_COLUMNS, Math.max(2, items.length));
        return await runner.frame(contactSheet(items, columns), join(workDir, 'sheet'), 0, signal);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async submit({ shot, aspectRatios, captions, scene, sharedCss, assets }, signal, onRatio) {
      const key = sceneKey(shot);
      const left = attemptsLeft(shot.id);
      if (left > 0) {
        // Counted before anything is awaited, so calls made together cannot pass the cap.
        attempts.set(shot.id, (attempts.get(shot.id) ?? 0) + 1);
        turnAttempts += 1;
      }
      const stored = parseScenes(await store.read());
      const earlier = stored.scenes[key];
      const earlierKept = aspectRatios.some(ratio => !misfit(earlier, shot, ratio));
      if (left <= 0) return { status: 'capped', errors: [], warnings: [], attemptsLeft: 0, earlierKept, sheets: [] };

      const rejected = (errors: string[], warnings: string[] = [], sheets: SceneSheet[] = []): SceneResult => ({
        status: 'rejected',
        errors,
        warnings,
        attemptsLeft: attemptsLeft(shot.id),
        earlierKept,
        sheets,
      });
      const workDir = await mkdtemp(join(tmpdir(), 'b4m-scene-'));
      try {
        const folder = await project();
        if (!folder) return rejected(['no project folder is linked.']);
        const authored = {
          scene,
          sharedCss: sharedCss ?? stored.sharedCss,
          assets: await copyAssets(folder, assets, join(workDir, 'files')),
          durationSeconds: durationOf(shot) / 1000,
        };
        const reviews: { aspectRatio: string; review: SceneReview }[] = [];
        const sheets: SceneSheet[] = [];
        // One at a time: each check runs a browser of its own.
        for (const aspectRatio of aspectRatios) {
          onRatio?.(aspectRatio);
          const shape = shapeOf(aspectRatio, captions, shot);
          try {
            const review = await runner.review({ ...authored, ...shape }, workDir, signal);
            reviews.push({ aspectRatio, review });
            sheets.push(...(await drawSheet(review, shape, aspectRatios.length > 1, workDir, signal)));
          } catch (error) {
            if (signal.aborted) throw error;
            reviews.push({ aspectRatio, review: { errors: [errorText(error)], warnings: [], frames: [] } });
          }
          signal.throwIfAborted();
        }
        const errors = byRatio(reviews, 'errors', MAX_ERRORS);
        const warnings = byRatio(reviews, 'warnings', MAX_WARNINGS);
        if (errors.length) return rejected(errors, warnings, sheets);
        await save(key, {
          html: scene.html,
          css: scene.css,
          script: scene.script,
          sharedCss: authored.sharedCss,
          assets: assets.map(({ path, name }) => ({ path, name })),
          aspectRatios: [...aspectRatios],
          captions,
          durationMs: durationOf(shot),
        });
        return {
          status: 'saved',
          errors: [],
          warnings,
          attemptsLeft: attemptsLeft(shot.id),
          earlierKept: false,
          sheets,
        };
      } catch (error) {
        if (signal.aborted) throw error;
        return rejected([errorText(error)]);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async has(shot, aspectRatios) {
      const saved = parseScenes(await store.read()).scenes[sceneKey(shot)];
      return aspectRatios.some(ratio => !misfit(saved, shot, ratio));
    },

    async prepare(shot, aspectRatio, workDir) {
      const saved = parseScenes(await store.read()).scenes[sceneKey(shot)];
      const reason = misfit(saved, shot, aspectRatio);
      if (!saved || reason) return { reason: reason ?? '' };
      try {
        const folder = await project();
        if (!folder) return { reason: 'no project folder is linked, so the art of its scene is not available.' };
        const authored: AuthoredShot = {
          scene: { html: saved.html, css: saved.css, script: saved.script },
          sharedCss: saved.sharedCss,
          assets: await copyAssets(folder, saved.assets, join(workDir, 'scene-files')),
          ...shapeOf(aspectRatio, saved.captions ?? true, shot),
          durationSeconds: saved.durationMs / 1000,
        };
        const at = Number((authored.durationSeconds * KEY_FRAME_FRACTION).toFixed(2));
        return {
          frame: signal => runner.frame(authored, workDir, at, signal),
          render: signal => runner.render(authored, workDir, signal),
        };
      } catch (error) {
        return { reason: `its scene could not be prepared: ${errorText(error)}` };
      }
    },
  };
}
