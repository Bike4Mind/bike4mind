import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { requestCaptionFraction } from './captionSpace';
import { findHyperframes, forgetHyperframes, HYPERFRAMES_NOT_INSTALLED, runHyperframes } from './hyperframesCli';
import type {
  LocalGenerationRequest,
  LocalGenerationResult,
  LocalGenerator,
  LocalGeneratorAvailability,
} from './LocalGenerator';
import {
  copyBrandLogo,
  copyBrandScreen,
  readBrand,
  readScreen,
  sharedKeyFrameBrand,
  type KeyFrameBrandSource,
} from './renderedFrameGenerator';
import { readImageColor, shotImageColor, type ImageColorReader } from './imageColor';
import { hasSceneMark } from './sceneMark';
import { overlayWords, pickSceneTemplate, sceneShot } from './sceneStyle';
import { readScreenPixels, type ScreenPixelsReader } from './screenFocus';
import { SCENE_FPS, buildSceneHtml } from './sceneTemplates';

const SHORT_SIDE_PX = 1080;
// Storyboard shots are capped at 30 s (productionTools.ts).
const MAX_SHOT_SECONDS = 30;
const DOCTOR_TIMEOUT_MS = 60_000;
// probe() runs before every Direct turn and once per shot, and doctor launches a browser, so its answer is cached.
const PROBE_READY_TTL_MS = 30 * 60_000;
const PROBE_UNAVAILABLE_TTL_MS = 5 * 60_000;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

export interface ClipGeneratorDeps {
  find: typeof findHyperframes;
  forget: typeof forgetHyperframes;
  run: typeof runHyperframes;
  brand?: KeyFrameBrandSource;
  imageColor?: ImageColorReader;
  screenPixels?: ScreenPixelsReader;
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** Frame size for `ratio` ("16:9"), its short side 1080 px and both sides even for the encoder. */
export function frameSize(ratio: string): { width: number; height: number } {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/.exec(ratio);
  const w = match ? Number(match[1]) : 0;
  const h = match ? Number(match[2]) : 0;
  if (!(w > 0 && h > 0)) throw new Error(`"${ratio}" is not an aspect ratio.`);
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  return w >= h
    ? { width: even((SHORT_SIDE_PX * w) / h), height: SHORT_SIDE_PX }
    : { width: SHORT_SIDE_PX, height: even((SHORT_SIDE_PX * h) / w) };
}

/**
 * How a shot is animated: its own scene when the key frame was rendered from it or there is none, else the
 * key frame from elsewhere (an upload, a credits image) shown whole under an animated text layer.
 */
export type ClipSource = { kind: 'scene' } | { kind: 'image'; path: string; extension: string };

export async function clipSource(
  request: Pick<LocalGenerationRequest, 'inputPath' | 'productionId' | 'shotId' | 'signal'>
): Promise<ClipSource> {
  const { inputPath, signal } = request;
  if (!inputPath) return { kind: 'scene' };
  const extension = extname(inputPath).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension))
    throw new Error(`its key frame is not an image (${extension || 'no extension'}).`);
  if (extension === '.png' && hasSceneMark(await readFile(inputPath, { signal }), request)) return { kind: 'scene' };
  return { kind: 'image', path: inputPath, extension };
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

function safeName(id: string | undefined): string {
  const cleaned = (id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned || 'shot';
}

export function createHyperframesClipGenerator(deps: ClipGeneratorDeps): LocalGenerator {
  const now = deps.now ?? Date.now;
  let cachedProbe: { result: LocalGeneratorAvailability; until: number } | undefined;
  let pendingProbe: Promise<LocalGeneratorAvailability> | undefined;

  async function probe(): Promise<LocalGeneratorAvailability> {
    // npm installs .cmd shims on Windows, which execFile cannot spawn without a shell.
    if ((deps.platform ?? process.platform) === 'win32') {
      return { available: false, reason: 'Local clips are not supported on Windows yet.' };
    }
    if (cachedProbe && now() < cachedProbe.until) return { ...cachedProbe.result };
    pendingProbe ??= checkReady()
      .then(result => {
        cachedProbe = { result, until: now() + (result.available ? PROBE_READY_TTL_MS : PROBE_UNAVAILABLE_TTL_MS) };
        return result;
      })
      .finally(() => {
        pendingProbe = undefined;
      });
    return { ...(await pendingProbe) };
  }

  async function checkReady(): Promise<LocalGeneratorAvailability> {
    if (!(await deps.find())) return { available: false, reason: HYPERFRAMES_NOT_INSTALLED };
    try {
      const { stdout } = await deps.run(['doctor', '--json'], {
        cwd: tmpdir(),
        signal: new AbortController().signal,
        timeoutMs: DOCTOR_TIMEOUT_MS,
      });
      const report: unknown = JSON.parse(stdout);
      // doctor always exits 0; its `ok` covers Node, FFmpeg and the headless browser the render needs.
      if (typeof report === 'object' && report !== null && (report as { ok?: unknown }).ok === false) {
        return {
          available: false,
          reason: 'HyperFrames is installed but not ready to render (run `npx hyperframes doctor` for details).',
        };
      }
      return { available: true };
    } catch (error) {
      // A CLI uninstalled since it was found fails doctor; look again so the reason says so.
      deps.forget();
      if (!(await deps.find())) return { available: false, reason: HYPERFRAMES_NOT_INSTALLED };
      return { available: false, reason: `Could not check HyperFrames: ${(error as Error).message}` };
    }
  }

  async function generate(request: LocalGenerationRequest): Promise<LocalGenerationResult> {
    const { signal } = request;
    signal.throwIfAborted();
    const label = request.shotId ? `Shot ${request.shotId}` : 'Shot';
    try {
      const source = await clipSource(request);
      const shot = sceneShot(request);
      if (source.kind === 'scene' && !shot.text.headline) throw new Error('it has no title or line to animate.');
      const seconds = request.durationSeconds;
      if (!(Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_SHOT_SECONDS)) {
        throw new Error(`its length (${String(seconds)}s) must be between 0 and ${MAX_SHOT_SECONDS} seconds.`);
      }
      const size = frameSize(request.aspectRatio);

      const projectDir = join(request.workDir, `clip-${safeName(request.shotId)}`);
      await mkdir(projectDir, { recursive: true });
      let imageFile: string | undefined;
      if (source.kind === 'image') {
        imageFile = `keyframe${source.extension}`;
        await copyFile(source.path, join(projectDir, imageFile));
      }
      const brand = await readBrand(deps.brand, request);
      signal.throwIfAborted();
      const logoFile = await copyBrandLogo(brand, projectDir);
      const screenFile = source.kind === 'scene' ? await copyBrandScreen(brand, request, projectDir) : undefined;
      const screen = await readScreen(projectDir, screenFile, deps.screenPixels);
      const shotImage = imageFile ?? screenFile;
      const imageColor = await shotImageColor(brand.colors, shotImage && join(projectDir, shotImage), deps.imageColor);
      const html = buildSceneHtml({
        template: pickSceneTemplate(shot, { screens: !!screenFile }),
        words: source.kind === 'image' ? overlayWords(request) : shot.text,
        colors: brand.colors,
        ...(imageColor && { imageColor }),
        ...(brand.fontFamily && { fontFamily: brand.fontFamily }),
        ...(logoFile && { logoFile }),
        ...(imageFile && { imageFile }),
        ...(screenFile && { screenFile }),
        ...screen,
        ...(brand.screensArePage && { screenIsPage: true }),
        size,
        captionFraction: requestCaptionFraction(request, size),
        durationSeconds: seconds,
      });
      await writeFile(join(projectDir, 'index.html'), html, 'utf8');

      const output = join(projectDir, 'clip.mp4');
      // A clip left by an earlier render of this shot must not pass for this one.
      await rm(output, { force: true });
      try {
        await deps.run(['render', projectDir, '--output', output, '--fps', String(SCENE_FPS)], {
          cwd: projectDir,
          signal,
        });
      } catch (error) {
        // The CLI or its browser may have gone away since the last probe; check again next time.
        if (!isAbort(error, signal)) cachedProbe = undefined;
        throw error;
      }
      const rendered = await stat(output).catch(() => null);
      if (!rendered || rendered.size === 0) throw new Error('the render finished without writing a video.');
      return { path: output, mimeType: 'video/mp4', durationSeconds: seconds };
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      throw new Error(`${label}: the local clip render failed: ${(error as Error).message}`, { cause: error });
    }
  }

  return { id: 'hyperframes-clips', step: 'clips', probe, generate };
}

export const hyperframesClipGenerator = createHyperframesClipGenerator({
  find: findHyperframes,
  forget: forgetHyperframes,
  run: runHyperframes,
  brand: sharedKeyFrameBrand,
  imageColor: readImageColor,
  screenPixels: readScreenPixels,
});
