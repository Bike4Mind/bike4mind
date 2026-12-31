import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import type { StudioShot } from '@bike4mind/common';
import { readRegularFile, sniffImageMime } from '../../media/imageFile';
import type { ProductionTemplateId } from '@shared/productionTemplates';
import { DEFAULT_SHOT_DURATION_MS } from '../../tools/productionLayout';
import { getDirectLook, lookMaterial } from '../looks';
import type { ProjectDiscovery } from '../projectDiscovery';
import type { AuthoredScene, SceneLook } from './authoredScene';
import type { AuthoredSceneRunner, AuthoredShot, SceneAsset, SceneReview } from './authoredSceneRunner';
import { TYPICAL_LINE, captionFraction } from './captionSpace';
import { contactSheet } from './contactSheet';
import { frameSize } from './hyperframesClipGenerator';
import { showsAnyPicture, showsProduct } from './productShown';
import { isProductImagePath, type ProductImages } from './productImages';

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

/** Seconds: the look's example scene is drawn at this length, and shown at these moments in at most two shapes. */
const EXAMPLE_SECONDS = 4.5;
const EXAMPLE_TIMES = [1.2, 3.2];
const EXAMPLE_SHAPES = 2;

export const WORDS_ONLY =
  'this middle shot shows only words and decoration. Show the product being used: rebuild a real screen with its real ' +
  'labels, or use a real screenshot or art, and mark that element with data-product="what it is".';
export const BARE_END =
  'no logo or product picture is in this shot. If the project or the attached images have one, put it here.';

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
  /** Neither the first nor the last shot of the storyboard. */
  middle?: boolean;
  /** The scene brings all its styles: the shared ones neither reach it nor change. */
  selfContained?: boolean;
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
  /** The product images attached to the production, copied to this computer; absent when they are not offered. */
  images?: ProductImages;
  /** The production's look; absent when it has none. */
  template?: ChosenLook;
  /** The production's look explained, with frames of it in these shapes; null when it has none. */
  style(
    aspectRatios: readonly string[],
    captions: boolean,
    signal: AbortSignal
  ): Promise<{ text: string; sheets: SceneSheet[] } | null>;
  /** One PNG contact sheet of listed image files, numbered from 1 in the order given. */
  look(paths: readonly string[], signal: AbortSignal): Promise<Buffer>;
  /** Several shots' sheets of one shape as one PNG, so the frames of a whole film cost one image. */
  overview(sheets: readonly { label: string; png: Buffer }[], signal: AbortSignal): Promise<Buffer>;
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
  images?: ProductImages;
  look?: ChosenLook;
}

/** A look with the colours it was tuned to, so a saved scene renders the same after either is changed. */
export interface ChosenLook {
  id: ProductionTemplateId;
  /** The product's own, #RRGGBB, main one first. */
  colors: readonly string[];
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
  look?: ChosenLook;
}

interface SavedScenes {
  sharedCss: string;
  /** The look `sharedCss` was written for. */
  look?: ProductionTemplateId;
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
function shapeOf(aspectRatio: string, captions: boolean, shot: Pick<StudioShot, 'voiceLine'>) {
  const size = frameSize(aspectRatio);
  return { aspectRatio, size, captionFraction: captions ? captionFraction(shot.voiceLine, size) : 0 };
}

const lookFor = (
  look: ChosenLook | undefined,
  size: { width: number; height: number },
  seconds: number
): { look?: SceneLook } => (look ? { look: getDirectLook(look.id).build(look.colors, { ...size, seconds }) } : {});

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
      return {
        sharedCss: parsed.sharedCss,
        ...(parsed.look ? { look: parsed.look } : {}),
        scenes: { ...parsed.scenes },
      };
    }
  } catch {
    // Missing or damaged: the shots are drawn from templates until they are authored again.
  }
  return { sharedCss: '', scenes: {} };
}

/** A shot with a saved scene, and the look that scene was written in. */
export interface ShotLook {
  shotId: string;
  look?: ProductionTemplateId;
}

/** The shots whose saved scene was written in another look than `look`, from the text the scene store keeps. */
export function scenesInOtherLooks(
  text: string | null,
  shots: readonly StudioShot[],
  look: ProductionTemplateId | undefined
): ShotLook[] {
  const { scenes } = parseScenes(text);
  return shots.flatMap(shot => {
    const saved = scenes[sceneKey(shot)];
    if (!saved || saved.look?.id === look) return [];
    return [{ shotId: shot.id, ...(saved.look ? { look: saved.look.id } : {}) }];
  });
}

async function copyAssets(
  project: ProjectDiscovery | null,
  images: ProductImages | undefined,
  wanted: readonly SceneAssetRequest[],
  dir: string,
  source: 'attached' | 'saved' = 'attached'
): Promise<SceneAsset[]> {
  if (wanted.length > MAX_SCENE_ASSETS) throw new Error(`one scene takes at most ${MAX_SCENE_ASSETS} assets.`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const copied: SceneAsset[] = [];
  let total = 0;
  for (const { path, name } of wanted) {
    const attached = isProductImagePath(path) ? ((await images?.locate(path, source)) ?? null) : null;
    if (!attached && !project) throw new Error(`${path} cannot be used: no project folder is linked.`);
    const real = attached ?? (await project?.locate(path));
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
  const { runner, store, images, look } = deps;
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
  function save(key: string, scene: SavedScene, keepShared = false): Promise<void> {
    const saving = writes.then(async () => {
      const { scenes, sharedCss, look: sharedLook } = parseScenes(await store.read());
      const shared = keepShared
        ? { sharedCss, look: sharedLook }
        : { sharedCss: scene.sharedCss, look: scene.look?.id };
      await store.write(
        JSON.stringify({
          ...shared,
          scenes: { ...scenes, [key]: scene },
        })
      );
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
    ...(images ? { images } : {}),
    ...(look ? { template: look } : {}),

    async style(aspectRatios, captions, signal) {
      if (!look) return null;
      const chosen = getDirectLook(look.id);
      const { scene, sharedCss } = chosen.example;
      const workDir = await mkdtemp(join(tmpdir(), 'b4m-look-'));
      const sheets: SceneSheet[] = [];
      try {
        for (const aspectRatio of aspectRatios.slice(0, EXAMPLE_SHAPES)) {
          const shape = shapeOf(aspectRatio, captions, { voiceLine: TYPICAL_LINE });
          const example = {
            scene,
            sharedCss,
            assets: [],
            durationSeconds: EXAMPLE_SECONDS,
            ...shape,
            ...lookFor(look, shape.size, EXAMPLE_SECONDS),
          };
          const frames: SceneReview['frames'] = [];
          for (const atSeconds of EXAMPLE_TIMES) {
            frames.push({ atSeconds, png: await runner.frame(example, workDir, atSeconds, signal) });
          }
          sheets.push(...(await drawSheet({ errors: [], warnings: [], frames }, shape, true, workDir, signal)));
        }
      } catch (error) {
        // The words and code still teach the look without its pictures.
        if (signal.aborted) throw error;
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
      return { text: lookMaterial(chosen), sheets };
    },

    async look(paths, signal) {
      const folder = await project();
      if (!folder && !images) throw new Error('no project folder is linked.');
      const font = paths.find(path => /\.(woff2?|ttf|otf)$/i.test(path));
      if (font) throw new Error(`${font} is not an image.`);
      const workDir = await mkdtemp(join(tmpdir(), 'b4m-art-'));
      try {
        const wanted = paths.map((path, index) => ({ path, name: `${index}${extname(path)}` }));
        const copies = await copyAssets(folder, images, wanted, join(workDir, 'files'));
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

    async overview(sheets, signal) {
      const workDir = await mkdtemp(join(tmpdir(), 'b4m-film-'));
      try {
        const items = await Promise.all(
          sheets.map(async ({ label, png }, index) => {
            const path = join(workDir, `shot-${index}.png`);
            await writeFile(path, png);
            return { path, label };
          })
        );
        // A PNG's width and height are at bytes 16 and 20.
        const first = sheets[0]!.png;
        const cellAspect = first.readUInt32BE(16) / first.readUInt32BE(20);
        const sheet = contactSheet(items, Math.min(2, items.length), { cellAspect });
        return await runner.frame(sheet, join(workDir, 'sheet'), 0, signal);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async submit({ shot, aspectRatios, captions, scene, sharedCss, assets, middle, selfContained }, signal, onRatio) {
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
        if (!folder && !images) return rejected(['no project folder is linked.']);
        if (look && middle && !showsProduct(scene, assets)) return rejected([WORDS_ONLY]);
        const authored = {
          scene,
          // Styles written for another look would fight this one.
          sharedCss: selfContained ? '' : (sharedCss ?? (stored.look === look?.id ? stored.sharedCss : '')),
          assets: await copyAssets(folder, images, assets, join(workDir, 'files')),
          durationSeconds: durationOf(shot) / 1000,
        };
        const reviews: { aspectRatio: string; review: SceneReview }[] = [];
        const sheets: SceneSheet[] = [];
        // One at a time: each check runs a browser of its own.
        for (const aspectRatio of aspectRatios) {
          onRatio?.(aspectRatio);
          const shape = shapeOf(aspectRatio, captions, shot);
          try {
            const review = await runner.review(
              { ...authored, ...shape, ...lookFor(look, shape.size, authored.durationSeconds) },
              workDir,
              signal
            );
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
        if (look && !middle && !showsProduct(scene, assets) && !showsAnyPicture(scene, assets)) warnings.push(BARE_END);
        if (errors.length) return rejected(errors, warnings, sheets);
        const passed: SavedScene = {
          html: scene.html,
          css: scene.css,
          script: scene.script,
          sharedCss: authored.sharedCss,
          assets: assets.map(({ path, name }) => ({ path, name })),
          aspectRatios: [...aspectRatios],
          captions,
          durationMs: durationOf(shot),
          ...(look ? { look: { id: look.id, colors: [...look.colors] } } : {}),
        };
        await save(key, passed, selfContained);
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
        if (!folder && !images) {
          return { reason: 'no project folder is linked, so the art of its scene is not available.' };
        }
        const shape = shapeOf(aspectRatio, saved.captions ?? true, shot);
        const authored: AuthoredShot = {
          scene: { html: saved.html, css: saved.css, script: saved.script },
          sharedCss: saved.sharedCss,
          assets: await copyAssets(folder, images, saved.assets, join(workDir, 'scene-files'), 'saved'),
          ...shape,
          durationSeconds: saved.durationMs / 1000,
          ...lookFor(saved.look, shape.size, saved.durationMs / 1000),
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
