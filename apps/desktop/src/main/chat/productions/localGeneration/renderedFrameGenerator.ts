import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { STUDIO_OUTPUT_DEFAULT_SIZES } from '@bike4mind/common';
import type { LocalGenerationRequest, LocalGenerator, LocalGeneratorAvailability } from './LocalGenerator';
import { imageSize } from '../../media/imageFile';
import { requestCaptionFraction } from './captionSpace';
import { fileSlug } from './fileSlug';
import { readImageColor, shotImageColor, type ImageColorReader } from './imageColor';
import { markSceneKeyFrame } from './sceneMark';
import { HYPERFRAMES_NOT_INSTALLED, HyperframesExitError, findHyperframes, runHyperframes } from './hyperframesCli';
import { SCENE_KEYFRAME_PREFIX, pickSceneTemplate, sceneShot } from './sceneStyle';
import { SCENE_SNAPSHOT_FRACTION, buildSceneHtml } from './sceneTemplates';
import { chooseScreen } from './screenChoice';
import { readScreenPixels, type ScreenPixels, type ScreenPixelsReader } from './screenFocus';
import { createTtlMemo } from './ttlMemo';

export const RENDERED_FRAMES_ID = 'rendered-frames';

/** What a rendered key frame takes from the production's brand kit; every field may be missing. */
export interface KeyFrameBrand {
  colors: readonly string[];
  fontFamily?: string;
  /** A local copy of the brand logo. */
  logoPath?: string;
  /** Local copies of the product images (screenshots), in brand kit order. */
  screenPaths?: readonly string[];
  /** What each of `screenPaths` shows (its original file name, README alt text), where that is known. */
  screenLabels?: readonly (string | undefined)[];
  /** `screenPaths` are captures of the project's own page, not screenshot files. */
  screensArePage?: boolean;
  /** Some brand image was not served yet, so the brand is read again soon instead of cached. */
  pending?: boolean;
}

/** Reads the production's brand kit; may write the logo into `workDir`. */
export type KeyFrameBrandSource = (
  productionId: string,
  workDir: string,
  signal: AbortSignal,
  brandRevision?: string
) => Promise<KeyFrameBrand>;

const LOGO_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const SCREEN_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const DEFAULT_SCENE_SECONDS = 4;
// Storyboard shots are capped at 30 s (productionTools.ts).
const MAX_SCENE_SECONDS = 30;
/** ms. */
const PROBE_TTL_MS = 30_000;
const VERSION_CHECK_TIMEOUT_MS = 30_000;
const BRAND_TTL_MS = 5 * 60_000;
const PENDING_BRAND_TTL_MS = 15_000;

export function keyFrameSize(aspectRatio: string): { width: number; height: number } {
  const sizes: Record<string, { width: number; height: number }> = STUDIO_OUTPUT_DEFAULT_SIZES;
  return sizes[aspectRatio] ?? STUDIO_OUTPUT_DEFAULT_SIZES['16:9'];
}

export const sceneSeconds = (seconds: number): number =>
  Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_SCENE_SECONDS) : DEFAULT_SCENE_SECONDS;

/** When every entrance of the scene has landed and its exit has not begun. */
export const sceneSnapshotSeconds = (seconds: number): number =>
  Number((sceneSeconds(seconds) * SCENE_SNAPSHOT_FRACTION).toFixed(2));

export function keyFrameSnapshotArgs(frameDir: string, outDir: string, atSeconds: number): string[] {
  return ['snapshot', frameDir, '--at', String(atSeconds), '--no-end', '--keep', '--output', outDir, '--json'];
}

/** The production's brand, or one with no colours when there is none or it cannot be read. */
export async function readBrand(
  source: KeyFrameBrandSource | undefined,
  request: Pick<LocalGenerationRequest, 'productionId' | 'workDir' | 'signal' | 'options'>
): Promise<KeyFrameBrand> {
  if (!source) return { colors: [] };
  const revision = request.options?.brandRevision;
  return source(
    request.productionId,
    request.workDir,
    request.signal,
    typeof revision === 'string' ? revision : undefined
  ).catch(() => ({ colors: [] }));
}

/** Copies the brand logo into a composition directory; returns its name there, or nothing when it cannot be used. */
export async function copyBrandLogo(brand: KeyFrameBrand, dir: string): Promise<string | undefined> {
  const extension = brand.logoPath ? extname(brand.logoPath).toLowerCase() : '';
  if (!brand.logoPath || !LOGO_EXTENSIONS.has(extension)) return undefined;
  const logoFile = `logo${extension}`;
  return copyFile(brand.logoPath, join(dir, logoFile)).then(
    () => logoFile,
    () => undefined
  );
}

/** Copies the product screen this shot shows into a composition directory; its name there, or nothing. */
export async function copyBrandScreen(
  brand: KeyFrameBrand,
  request: Pick<LocalGenerationRequest, 'prompt' | 'line' | 'options'>,
  dir: string
): Promise<string | undefined> {
  const screens = brand.screenPaths ?? [];
  const path =
    screens[
      chooseScreen(
        request,
        screens.map((_, index) => brand.screenLabels?.[index])
      )
    ];
  const extension = path ? extname(path).toLowerCase() : '';
  if (!path || !SCREEN_EXTENSIONS.has(extension)) return undefined;
  const screenFile = `screen${extension}`;
  return copyFile(path, join(dir, screenFile)).then(
    () => screenFile,
    () => undefined
  );
}

/** The copied screen's size and a small decoded copy; what cannot be read is left out. */
export async function readScreen(
  dir: string,
  screenFile: string | undefined,
  readPixels: ScreenPixelsReader | undefined
): Promise<{ screenSize?: { width: number; height: number }; screenPixels?: ScreenPixels }> {
  if (!screenFile) return {};
  const path = join(dir, screenFile);
  const size = await readFile(path)
    .then(imageSize)
    .catch(() => undefined);
  const pixels = await readPixels?.(path).catch(() => undefined);
  return { ...(size?.width && size.height && { screenSize: size }), ...(pixels && { screenPixels: pixels }) };
}

export interface RenderedFrameDeps {
  brand?: KeyFrameBrandSource;
  imageColor?: ImageColorReader;
  screenPixels?: ScreenPixelsReader;
  warn?: (message: string) => void;
  findCli?: typeof findHyperframes;
  runCli?: typeof runHyperframes;
  now?: () => number;
}

/**
 * Key frames rendered with HyperFrames from the shot's animated scene (sceneTemplates.ts), snapshotted once it is
 * all on screen; needs no GPU. The PNG is tagged (sceneMark.ts) so the clip step renders the scene itself.
 */
export function createRenderedFrameGenerator(deps: RenderedFrameDeps = {}): LocalGenerator {
  const findCli = deps.findCli ?? findHyperframes;
  const runCli = deps.runCli ?? runHyperframes;
  const probes = createTtlMemo<LocalGeneratorAvailability>(PROBE_TTL_MS, deps.now);

  /** `hyperframes snapshot` sometimes exits 1 and then succeeds unchanged, so one such failure is tried again. */
  async function snapshot(frameDir: string, outDir: string, atSeconds: number, signal: AbortSignal): Promise<void> {
    const run = () => runCli(keyFrameSnapshotArgs(frameDir, outDir, atSeconds), { cwd: frameDir, signal });
    try {
      await run();
    } catch (error) {
      if (signal.aborted || !(error instanceof HyperframesExitError)) throw error;
      deps.warn?.(`[studio] retrying a failed key frame snapshot: ${error.message}`);
      await rm(outDir, { recursive: true, force: true });
      await mkdir(outDir, { recursive: true });
      await run();
    }
  }

  return {
    id: RENDERED_FRAMES_ID,
    step: 'images',
    probe() {
      return probes.get('cli', async () => {
        if (!(await findCli())) return { available: false, reason: HYPERFRAMES_NOT_INSTALLED };
        // A CLI on PATH can still refuse to start, e.g. under a Node too old for it; find that out before a render.
        try {
          await runCli(['--version'], {
            cwd: tmpdir(),
            signal: AbortSignal.timeout(VERSION_CHECK_TIMEOUT_MS),
            timeoutMs: VERSION_CHECK_TIMEOUT_MS,
          });
          return { available: true };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          return { available: false, reason: `The HyperFrames CLI did not start: ${detail}` };
        }
      });
    },
    async generate(request) {
      const shot = sceneShot(request);
      if (!shot.text.headline) throw new Error('This shot has no title or line to put on its key frame.');
      const slug = fileSlug(request.shotId);
      const frameDir = join(request.workDir, `keyframe-${slug}`);
      const outDir = join(frameDir, 'out');
      await rm(outDir, { recursive: true, force: true });
      await mkdir(outDir, { recursive: true });
      const brand = await readBrand(deps.brand, request);
      request.signal.throwIfAborted();
      const logoFile = await copyBrandLogo(brand, frameDir);
      const screenFile = await copyBrandScreen(brand, request, frameDir);
      const screen = await readScreen(frameDir, screenFile, deps.screenPixels);
      const imageColor = await shotImageColor(brand.colors, screenFile && join(frameDir, screenFile), deps.imageColor);
      const seconds = sceneSeconds(request.durationSeconds);
      const size = keyFrameSize(request.aspectRatio);
      const html = buildSceneHtml({
        template: pickSceneTemplate(shot, { screens: !!screenFile }),
        words: shot.text,
        colors: brand.colors,
        ...(imageColor && { imageColor }),
        ...(brand.fontFamily && { fontFamily: brand.fontFamily }),
        ...(logoFile && { logoFile }),
        ...(screenFile && { screenFile }),
        ...screen,
        ...(brand.screensArePage && { screenIsPage: true }),
        size,
        captionFraction: requestCaptionFraction(request, size),
        durationSeconds: seconds,
      });
      await writeFile(join(frameDir, 'index.html'), html, 'utf8');
      await snapshot(frameDir, outDir, sceneSnapshotSeconds(seconds), request.signal);
      const still = (await readdir(outDir).catch(() => [])).find(name => name.toLowerCase().endsWith('.png'));
      const path = join(frameDir, `${SCENE_KEYFRAME_PREFIX}${slug}.png`);
      if (still) {
        await rename(join(outDir, still), path);
        await writeFile(path, markSceneKeyFrame(await readFile(path), request));
      }
      const rendered = still ? await stat(path).catch(() => null) : null;
      if (!rendered?.size) throw new Error('HyperFrames finished without writing the key frame.');
      return { path, mimeType: 'image/png' };
    },
  };
}

type BrandCacheOptions = { scope?: () => string | null; warn?: (message: string) => void };
const brandTtl = (brand: KeyFrameBrand) => (brand.pending ? PENDING_BRAND_TTL_MS : BRAND_TTL_MS);
const brands = createTtlMemo<KeyFrameBrand>(BRAND_TTL_MS, undefined, brandTtl);
let brandSource: KeyFrameBrandSource | null = null;
let brandCacheOptions: BrandCacheOptions = {};

/** Main sets this once signed-in calls are possible; until then scenes have no brand. */
export function setKeyFrameBrandSource(source: KeyFrameBrandSource | null, options: BrandCacheOptions = {}): void {
  brandSource = source;
  brandCacheOptions = options;
  brands.clear();
}

/**
 * Keep a production's brand across shots in a private temporary directory for the cache lifetime.
 */
export function memoizeBrandSource(
  source: () => KeyFrameBrandSource | null,
  options: () => BrandCacheOptions = () => ({})
): KeyFrameBrandSource {
  return async (productionId, _workDir, signal, brandRevision) => {
    const current = source();
    const { scope = () => '', warn } = options();
    const account = scope();
    if (!current || account === null) return { colors: [] };
    const key = JSON.stringify([account, productionId]);
    const load = async () => {
      const directory = await mkdtemp(join(tmpdir(), 'b4m-studio-brand-'));
      const cleanup = () =>
        rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
          warn?.(`Could not remove temporary Studio brand images: ${String(error)}`);
        });
      try {
        if (scope() !== account) throw new Error('Account changed while loading Studio brand images.');
        const loaded = await current(productionId, directory, signal);
        if (scope() !== account) throw new Error('Account changed while loading Studio brand images.');
        if (loaded.logoPath || loaded.screenPaths?.length) {
          setTimeout(() => void cleanup(), brandTtl(loaded)).unref();
        } else {
          await cleanup();
        }
        return loaded;
      } catch (error) {
        await cleanup();
        throw error;
      }
    };
    const cached = brands.get(key, load, brandRevision);
    const brand = await cached;
    if (scope() !== account) return { colors: [] };
    const files = [...(brand.logoPath ? [brand.logoPath] : []), ...(brand.screenPaths ?? [])];
    const present = await Promise.all(
      files.map(path =>
        stat(path).then(
          () => true,
          () => false
        )
      )
    );
    if (present.includes(false)) {
      brands.delete(key, cached);
      const reloaded = await brands.get(key, load, brandRevision);
      return scope() === account ? reloaded : { colors: [] };
    }
    return scope() === account ? brand : { colors: [] };
  };
}

/** Shared by the key frame and clip generators, so a production's brand is read once for both steps. */
export const sharedKeyFrameBrand = memoizeBrandSource(
  () => brandSource,
  () => brandCacheOptions
);

export const renderedFrameGenerator = createRenderedFrameGenerator({
  brand: sharedKeyFrameBrand,
  imageColor: readImageColor,
  screenPixels: readScreenPixels,
  warn: message => brandCacheOptions.warn?.(message),
});
