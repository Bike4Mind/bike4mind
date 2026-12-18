import { readFile } from 'node:fs/promises';
import { BLESSED_SCRIPT_PATHS, UnprocessableEntityError } from '@bike4mind/common';
import type { installedAppService } from '@bike4mind/services';
import { ReactArtifactTranspileError, UnsupportedReactDependencyError } from '../services/publish/reactArtifactErrors';
import { buildReactArtifactBundle } from '../services/publish/reactBundleRunner';
import { PUBLISH_HOST } from '../services/publish/validateBundle';

type AppSourceRenderer = installedAppService.AppSourceRenderer;
type AppSourceFile = installedAppService.AppSourceFile;

const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';
const SCRIPT_CONTENT_TYPE = 'text/javascript; charset=utf-8';
// The largest blessed UMD is about 1 MB; anything far past that is not the file we expect.
const MAX_BLESSED_SCRIPT_BYTES = 8 * 1024 * 1024;
const BLESSED_SCRIPT_FETCH_TIMEOUT_MS = 15_000;

/** Loads the bytes of a blessed `/static/lib/...` script by its absolute path. */
export type BlessedScriptLoader = (blessedPath: string) => Promise<Uint8Array>;

export type AppSourceRendererDeps = {
  buildReactBundle?: (input: { source: string; title: string }) => Promise<{ indexHtml: string }>;
  loadBlessedScript?: BlessedScriptLoader;
};

const encoder = new TextEncoder();

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

/** A full document is served as written; a fragment gets the smallest document around it. */
function htmlEntry(source: string, title: string): string {
  if (/<html[\s>]/i.test(source)) return source;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head><body>
${source}
</body></html>`;
}

async function buildReactEntry(
  source: string,
  title: string,
  buildReactBundle: NonNullable<AppSourceRendererDeps['buildReactBundle']>
): Promise<string> {
  try {
    return (await buildReactBundle({ source, title })).indexHtml;
  } catch (error) {
    if (error instanceof UnsupportedReactDependencyError || error instanceof ReactArtifactTranspileError) {
      throw new UnprocessableEntityError(error.message);
    }
    throw error;
  }
}

const SCRIPT_SRC_PATTERN = /<script src="([^"]+)"><\/script>/g;
const ANY_SCRIPT_SRC_PATTERN = /<script\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]+)/gi;
const BLESSED_ORIGIN = PUBLISH_HOST ? `https://${PUBLISH_HOST}` : '';

/**
 * Points the React page's blessed runtime scripts at copies inside the bundle: an installed app
 * runs with its network closed, so it can only load what it carries. Returns the rewritten page
 * and the blessed paths it now needs. Any other script source is a renderer bug.
 */
export function localizeBlessedScripts(indexHtml: string): { html: string; blessedPaths: string[] } {
  const blessedPaths = new Set<string>();
  const html = indexHtml.replace(SCRIPT_SRC_PATTERN, (_tag, src: string) => {
    const blessedPath = BLESSED_ORIGIN && src.startsWith(`${BLESSED_ORIGIN}/`) ? src.slice(BLESSED_ORIGIN.length) : src;
    if (!BLESSED_SCRIPT_PATHS.includes(blessedPath)) {
      throw new Error(`React bundle references a script outside the blessed set: ${src}`);
    }
    blessedPaths.add(blessedPath);
    return `<script src="${blessedPath.slice(1)}"></script>`;
  });
  // A script tag of another shape would not be localized and would fail offline; fail the build instead.
  const leftover = [...html.matchAll(ANY_SCRIPT_SRC_PATTERN)].find(([, src]) => !blessedPaths.has(`/${src}`));
  if (leftover) throw new Error(`React bundle has a script tag the renderer cannot localize: ${leftover[0]}`);
  return { html, blessedPaths: [...blessedPaths] };
}

async function fetchBlessedScript(blessedPath: string): Promise<Uint8Array> {
  const response = await fetch(`${BLESSED_ORIGIN}${blessedPath}`, {
    signal: AbortSignal.timeout(BLESSED_SCRIPT_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Fetching ${blessedPath} failed with HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BLESSED_SCRIPT_BYTES) {
    throw new Error(`Fetched ${blessedPath} has an unexpected size (${bytes.byteLength} bytes)`);
  }
  return bytes;
}

/**
 * Local and self-host runtimes serve `public/` from the Next app's own directory. The path is a
 * template literal, never a path.* call, so the file tracer does not sweep `public/` into the
 * standalone build (apps/client/scripts/check-standalone-tree.mjs; see server/help/contentPath.ts).
 * `blessedPath` is already one of the blessed `/static/lib/...` paths.
 */
async function readBlessedScriptFromDisk(blessedPath: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(`${process.cwd()}/public${blessedPath}`));
}

const blessedScriptCache = new Map<string, Promise<Uint8Array>>();

/**
 * Loads a blessed script from the deployment that serves it (the publish host), or from disk when
 * there is none. The paths are version-pinned and immutable, so each is loaded once per process;
 * a failed load is not cached.
 */
export const loadBlessedScript: BlessedScriptLoader = blessedPath => {
  if (!BLESSED_SCRIPT_PATHS.includes(blessedPath)) {
    return Promise.reject(new Error(`Not a blessed script: ${blessedPath}`));
  }
  const cached = blessedScriptCache.get(blessedPath);
  if (cached) return cached;
  const loading = (BLESSED_ORIGIN ? fetchBlessedScript : readBlessedScriptFromDisk)(blessedPath);
  blessedScriptCache.set(blessedPath, loading);
  loading.catch(() => blessedScriptCache.delete(blessedPath));
  return loading;
};

/**
 * The installed-app source renderer: an HTML artifact becomes its document; a React artifact goes
 * through the publish-time transpiler (reactBundleRunner) and carries its blessed runtime scripts.
 */
export function createAppSourceRenderer(deps: AppSourceRendererDeps = {}): AppSourceRenderer {
  const buildReactBundle = deps.buildReactBundle ?? buildReactArtifactBundle;
  const loadScript = deps.loadBlessedScript ?? loadBlessedScript;
  return async ({ kind, source, title, entryPath }) => {
    if (kind === 'html') {
      return [{ path: entryPath, bytes: encoder.encode(htmlEntry(source, title)), contentType: HTML_CONTENT_TYPE }];
    }
    const { html, blessedPaths } = localizeBlessedScripts(await buildReactEntry(source, title, buildReactBundle));
    const scripts: AppSourceFile[] = await Promise.all(
      blessedPaths.map(async blessedPath => ({
        path: blessedPath.slice(1),
        bytes: await loadScript(blessedPath),
        contentType: SCRIPT_CONTENT_TYPE,
        runtime: true as const,
      }))
    );
    return [{ path: entryPath, bytes: encoder.encode(html), contentType: HTML_CONTENT_TYPE }, ...scripts];
  };
}
