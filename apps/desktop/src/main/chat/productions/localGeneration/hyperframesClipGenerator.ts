import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { findHyperframes, forgetHyperframes, HYPERFRAMES_NOT_INSTALLED, runHyperframes } from './hyperframesCli';
import type {
  LocalGenerationRequest,
  LocalGenerationResult,
  LocalGenerator,
  LocalGeneratorAvailability,
} from './LocalGenerator';

export const CLIP_MOVES = ['punch-in', 'ken-burns', 'parallax', 'caption-reveal'] as const;
export type ClipMove = (typeof CLIP_MOVES)[number];

const DEFAULT_MOVE: ClipMove = 'ken-burns';
const FPS = 30;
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
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** The first move named in `prompt` ("punch in", "Ken-Burns", ...), or Ken Burns when none is. */
export function pickMove(prompt: string | undefined): ClipMove {
  const words = (prompt ?? '').toLowerCase().replace(/[\s_]+/g, '-');
  let best: { move: ClipMove; at: number } | undefined;
  for (const move of CLIP_MOVES) {
    const at = words.indexOf(move);
    if (at >= 0 && (!best || at < best.at)) best = { move, at };
  }
  return best?.move ?? DEFAULT_MOVE;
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function captionOf(request: LocalGenerationRequest): string | undefined {
  const fromOptions = request.options?.caption;
  const text = typeof fromOptions === 'string' ? fromOptions : request.line;
  const trimmed = text?.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed : undefined;
}

interface Composition {
  move: ClipMove;
  width: number;
  height: number;
  durationSeconds: number;
  imageFile: string;
  caption?: string;
}

function moveCss(move: ClipMove, seconds: number): string {
  const run = (name: string, ease = 'cubic-bezier(0.33, 0, 0.2, 1)') =>
    `animation: ${name} ${seconds}s ${ease} 0s 1 both;`;
  switch (move) {
    case 'punch-in':
      return `
      .frame { transform-origin: 50% 45%; ${run('punch-in', 'cubic-bezier(0.16, 1, 0.3, 1)')} }
      @keyframes punch-in { from { transform: scale(1); } 18% { transform: scale(1.14); } to { transform: scale(1.2); } }`;
    case 'parallax':
      return `
      .back { filter: blur(12px) brightness(0.7); ${run('parallax-back', 'linear')} }
      .front { inset: 8%; border-radius: 24px; overflow: hidden; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55); ${run('parallax-front', 'linear')} }
      @keyframes parallax-back { from { transform: scale(1.25) translateX(4%); } to { transform: scale(1.25) translateX(-4%); } }
      @keyframes parallax-front { from { transform: translateX(-1.5%) scale(1.02); } to { transform: translateX(1.5%) scale(1.02); } }`;
    case 'caption-reveal':
    case 'ken-burns':
      return `
      .frame { transform-origin: 40% 40%; ${run('ken-burns', 'linear')} }
      @keyframes ken-burns { from { transform: scale(1.04) translate(1.5%, 1%); } to { transform: scale(1.16) translate(-1.5%, -1%); } }`;
  }
}

const CAPTION_CSS = `
      .caption { position: absolute; left: 6%; right: 6%; bottom: 8%; display: flex; justify-content: center; }
      .caption p {
        margin: 0; max-width: 100%; padding: 0.4em 0.8em; border-radius: 12px;
        background: rgba(0, 0, 0, 0.55); color: #fff; text-align: center;
        font: 600 56px/1.25 system-ui, -apple-system, "Segoe UI", sans-serif;
        animation: caption-reveal 0.8s cubic-bezier(0.16, 1, 0.3, 1) 0.3s 1 both;
      }
      @keyframes caption-reveal {
        from { opacity: 0; transform: translateY(24px); clip-path: inset(0 100% 0 0); }
        to { opacity: 1; transform: translateY(0); clip-path: inset(0 0 0 0); }
      }`;

/**
 * A standalone, seek-safe HyperFrames composition for one shot: the key frame with one camera move,
 * driven by finite CSS keyframes (nothing fetched at render time). The caption shows only for the
 * caption-reveal move. The root carries data-no-timeline because no GSAP timeline is registered; without
 * it the renderer polls 45 s for one on every render.
 */
export function buildComposition(c: Composition): string {
  const seconds = Number(c.durationSeconds.toFixed(3));
  const image = escapeHtml(c.imageFile);
  const layers =
    c.move === 'parallax'
      ? `<div class="layer back"><img src="${image}" alt="" /></div>
        <div class="layer front"><img src="${image}" alt="" /></div>`
      : `<div class="layer frame"><img src="${image}" alt="" /></div>`;
  const caption =
    c.move === 'caption-reveal' && c.caption
      ? `\n        <div class="caption"><p id="shot-caption">${escapeHtml(c.caption)}</p></div>`
      : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${c.width}, height=${c.height}" />
    <title>Shot</title>
    <style>
      body { margin: 0; background: #000; }
      #root { position: relative; width: 100%; height: 100%; overflow: hidden; background: #000; }
      .clip { position: absolute; inset: 0; overflow: hidden; }
      .layer { position: absolute; inset: 0; display: block; }
      .layer img { display: block; width: 100%; height: 100%; object-fit: cover; }${moveCss(c.move, seconds)}${caption ? CAPTION_CSS : ''}
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="shot" data-no-timeline data-start="0" data-width="${c.width}" data-height="${c.height}" data-duration="${seconds}" data-fps="${FPS}">
      <section id="shot-clip" class="clip" data-start="0" data-duration="${seconds}" data-track-index="0">
        ${layers}${caption}
      </section>
    </div>
  </body>
</html>
`;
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
    const shot = request.shotId ? `Shot ${request.shotId}` : 'Shot';
    try {
      if (!request.inputPath) throw new Error('it has no key frame to animate yet.');
      const extension = extname(request.inputPath).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(extension))
        throw new Error(`its key frame is not an image (${extension || 'no extension'}).`);
      const seconds = request.durationSeconds;
      if (!(Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_SHOT_SECONDS)) {
        throw new Error(`its length (${String(seconds)}s) must be between 0 and ${MAX_SHOT_SECONDS} seconds.`);
      }
      const { width, height } = frameSize(request.aspectRatio);

      const projectDir = join(request.workDir, `clip-${safeName(request.shotId)}`);
      await mkdir(projectDir, { recursive: true });
      const imageFile = `keyframe${extension}`;
      await copyFile(request.inputPath, join(projectDir, imageFile));
      const html = buildComposition({
        move: pickMove(request.prompt),
        width,
        height,
        durationSeconds: seconds,
        imageFile,
        caption: captionOf(request),
      });
      await writeFile(join(projectDir, 'index.html'), html, 'utf8');

      const output = join(projectDir, 'clip.mp4');
      // A clip left by an earlier render of this shot must not pass for this one.
      await rm(output, { force: true });
      try {
        await deps.run(['render', projectDir, '--output', output, '--fps', String(FPS)], { cwd: projectDir, signal });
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
      throw new Error(`${shot}: the local clip render failed: ${(error as Error).message}`, { cause: error });
    }
  }

  return { id: 'hyperframes-clips', step: 'clips', probe, generate };
}

export const hyperframesClipGenerator = createHyperframesClipGenerator({
  find: findHyperframes,
  forget: forgetHyperframes,
  run: runHyperframes,
});
