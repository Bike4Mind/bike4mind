import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { STUDIO_OUTPUT_DEFAULT_SIZES } from '@bike4mind/common';
import type { LocalGenerationRequest, LocalGenerator, LocalGeneratorAvailability } from './LocalGenerator';
import { fileSlug } from './fileSlug';
import { HYPERFRAMES_NOT_INSTALLED, findHyperframes, runHyperframes } from './hyperframesCli';
import { createTtlMemo } from './ttlMemo';

export const RENDERED_FRAMES_ID = 'rendered-frames';

/** What a rendered key frame takes from the production's brand kit; every field may be missing. */
export interface KeyFrameBrand {
  colors: readonly string[];
  fontFamily?: string;
  /** A local copy of the brand logo. */
  logoPath?: string;
}

/** Reads the production's brand kit; may write the logo into `workDir`. */
export type KeyFrameBrandSource = (
  productionId: string,
  workDir: string,
  signal: AbortSignal
) => Promise<KeyFrameBrand>;

export interface KeyFrameText {
  headline: string;
  body?: string;
  kicker?: string;
}

const DEFAULT_BACKGROUND = '#101418';
const HEX = /^#[0-9a-fA-F]{6}$/;
const LOGO_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const COMPOSITION_ID = 'keyframe';
/** ms. */
const PROBE_TTL_MS = 30_000;
const VERSION_CHECK_TIMEOUT_MS = 30_000;
const BRAND_TTL_MS = 5 * 60_000;

const optionText = (options: Record<string, unknown> | undefined, key: string): string | undefined => {
  const value = options?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

/** Direct writes a rendered frame's words, not an image prompt: title, description and intent, else the line. */
export function keyFrameText(request: Pick<LocalGenerationRequest, 'prompt' | 'line' | 'options'>): KeyFrameText {
  const title = optionText(request.options, 'title');
  const description = optionText(request.options, 'description');
  const line = request.line?.trim() || undefined;
  const headline = title ?? line ?? request.prompt?.trim() ?? '';
  const body = [description, line].find(text => text && text !== headline);
  return {
    headline,
    ...(body && { body }),
    ...(optionText(request.options, 'intent') && { kicker: optionText(request.options, 'intent') }),
  };
}

export function keyFrameSize(aspectRatio: string): { width: number; height: number } {
  const sizes: Record<string, { width: number; height: number }> = STUDIO_OUTPUT_DEFAULT_SIZES;
  return sizes[aspectRatio] ?? STUDIO_OUTPUT_DEFAULT_SIZES['16:9'];
}

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** A family name safe inside a quoted CSS string; anything else falls back to the system stack. */
const cssFontStack = (family: string | undefined) => {
  const fallback = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
  const safe = family?.trim().replace(/[^\w\s-]/g, '');
  return safe ? `"${safe}", ${fallback}` : fallback;
};

export function keyFramePalette(colors: readonly string[]): { background: string; ink: string; accent: string } {
  const valid = colors.filter(color => HEX.test(color));
  const background = valid[0] ?? DEFAULT_BACKGROUND;
  const ink = luminance(background) > 0.4 ? '#111111' : '#ffffff';
  const accent = valid.find(color => color.toLowerCase() !== background.toLowerCase()) ?? ink;
  return { background, ink, accent };
}

/**
 * One still as a HyperFrames composition. The timeline is a paused stub rather than GSAP from a CDN, so the frame
 * renders offline and the snapshot at 0 s is the whole layout.
 */
export function buildKeyFrameHtml(input: {
  text: KeyFrameText;
  brand: KeyFrameBrand;
  size: { width: number; height: number };
  logoFile?: string;
}): string {
  const { text, size, logoFile } = input;
  const { background, ink, accent } = keyFramePalette(input.brand.colors);
  const short = Math.min(size.width, size.height);
  const pad = Math.round(short * 0.08);
  const headline = Math.round(short * (text.headline.length > 60 ? 0.07 : 0.095));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${size.width}, height=${size.height}" />
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body { width: ${size.width}px; height: ${size.height}px; overflow: hidden; background: ${background}; }
#root { position: relative; width: 100%; height: 100%; padding: ${pad}px; display: flex; flex-direction: column; justify-content: flex-end; gap: ${Math.round(pad * 0.3)}px; color: ${ink}; font-family: ${cssFontStack(input.brand.fontFamily)}; }
#band { position: absolute; left: 0; right: 0; bottom: 0; height: ${Math.round(pad * 0.18)}px; background: ${accent}; }
#logo { position: absolute; top: ${pad}px; left: ${pad}px; max-width: ${Math.round(short * 0.28)}px; max-height: ${Math.round(short * 0.12)}px; object-fit: contain; }
#kicker { color: ${accent}; font-size: ${Math.round(short * 0.03)}px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; }
#headline { font-size: ${headline}px; font-weight: 700; line-height: 1.05; letter-spacing: -0.02em; max-width: 90%; }
#body { font-size: ${Math.round(short * 0.035)}px; line-height: 1.35; opacity: 0.85; max-width: 80%; }
</style>
</head>
<body>
<div id="root" data-composition-id="${COMPOSITION_ID}" data-start="0" data-duration="1" data-width="${size.width}" data-height="${size.height}">
${logoFile ? `<img id="logo" src="${escapeHtml(logoFile)}" alt="" />\n` : ''}${text.kicker ? `<div id="kicker">${escapeHtml(text.kicker)}</div>\n` : ''}<h1 id="headline">${escapeHtml(text.headline)}</h1>
${text.body ? `<p id="body">${escapeHtml(text.body)}</p>\n` : ''}<div id="band"></div>
</div>
<script>
window.__timelines = window.__timelines || {};
var t = 0;
window.__timelines['${COMPOSITION_ID}'] = { duration: function () { return 1; }, totalDuration: function () { return 1; }, time: function () { return t; }, seek: function (s) { t = s; return this; }, pause: function () { return this; }, play: function () { return this; }, paused: function () { return true; }, progress: function () { return 0; }, getChildren: function () { return []; } };
</script>
</body>
</html>
`;
}

export function keyFrameSnapshotArgs(frameDir: string, outDir: string): string[] {
  return ['snapshot', frameDir, '--at', '0', '--no-end', '--keep', '--output', outDir, '--json'];
}

export interface RenderedFrameDeps {
  brand?: KeyFrameBrandSource;
  findCli?: typeof findHyperframes;
  runCli?: typeof runHyperframes;
  now?: () => number;
}

/** Key frames laid out from the shot's words and the brand kit and rendered with HyperFrames; needs no GPU. */
export function createRenderedFrameGenerator(deps: RenderedFrameDeps = {}): LocalGenerator {
  const findCli = deps.findCli ?? findHyperframes;
  const runCli = deps.runCli ?? runHyperframes;
  const probes = createTtlMemo<LocalGeneratorAvailability>(PROBE_TTL_MS, deps.now);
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
      const text = keyFrameText(request);
      if (!text.headline) throw new Error('This shot has no title or line to put on its key frame.');
      const frameDir = join(request.workDir, `keyframe-${fileSlug(request.shotId)}`);
      const outDir = join(frameDir, 'out');
      await mkdir(outDir, { recursive: true });
      const brand: KeyFrameBrand = deps.brand
        ? await deps.brand(request.productionId, request.workDir, request.signal).catch(() => ({ colors: [] }))
        : { colors: [] };
      request.signal.throwIfAborted();
      let logoFile: string | undefined;
      const extension = brand.logoPath ? extname(brand.logoPath).toLowerCase() : '';
      if (brand.logoPath && LOGO_EXTENSIONS.has(extension)) {
        logoFile = `logo${extension}`;
        await copyFile(brand.logoPath, join(frameDir, logoFile)).catch(() => {
          logoFile = undefined;
        });
      }
      const size = keyFrameSize(request.aspectRatio);
      await writeFile(join(frameDir, 'index.html'), buildKeyFrameHtml({ text, brand, size, logoFile }), 'utf8');
      await runCli(keyFrameSnapshotArgs(frameDir, outDir), { cwd: frameDir, signal: request.signal });
      const path = join(outDir, 'at-0s.png');
      const rendered = await stat(path).catch(() => null);
      if (!rendered?.size) throw new Error('HyperFrames finished without writing the key frame.');
      return { path, mimeType: 'image/png' };
    },
  };
}

let brandSource: KeyFrameBrandSource | null = null;
const brands = createTtlMemo<KeyFrameBrand>(BRAND_TTL_MS);

/** Main sets this once signed-in calls are possible; until then frames use the default palette. */
export function setKeyFrameBrandSource(source: KeyFrameBrandSource | null): void {
  brandSource = source;
  brands.clear();
}

/**
 * A production's brand is fetched once for a few minutes, not per shot. The logo file lives in the work dir of the
 * run that fetched it, so a cached brand whose logo is gone is fetched again.
 */
export function memoizeBrandSource(source: () => KeyFrameBrandSource | null): KeyFrameBrandSource {
  return async (productionId, workDir, signal) => {
    const current = source();
    if (!current) return { colors: [] };
    const brand = await brands.get(productionId, () => current(productionId, workDir, signal));
    if (brand.logoPath && !(await stat(brand.logoPath).catch(() => null))) {
      brands.delete(productionId);
      return brands.get(productionId, () => current(productionId, workDir, signal));
    }
    return brand;
  };
}

export const renderedFrameGenerator = createRenderedFrameGenerator({ brand: memoizeBrandSource(() => brandSource) });
