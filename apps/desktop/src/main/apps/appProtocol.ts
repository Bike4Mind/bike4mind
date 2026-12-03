import type { CustomScheme } from 'electron';
import { APP_URL_SCHEME, AppBundlePathSchema, appIdFromUrl, type AppId } from '@bike4mind/common';
import type { AppBundleFileRead, VerifiedAppBundle } from './bundleStore';

/**
 * The policy every installed-app document is served with. Inline script and style stay allowed
 * (artifacts are single-file HTML); everything else is the app's own origin or nothing, so an
 * app reaches no network and no other app. A header, not a meta tag: markup the app ships could
 * otherwise loosen it.
 */
export const INSTALLED_APP_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * The CSP a bundle's documents are served with. Every bundle gets INSTALLED_APP_CSP today; a
 * manifest-declared need (WebAssembly, eval) would widen it here, per bundle, never globally.
 */
export function cspFor(_bundle: VerifiedAppBundle): string {
  return INSTALLED_APP_CSP;
}

/**
 * The Content-Type a file is served with, from its extension, never from the descriptor: the
 * bundle chooses its file names, but not which of them the page may run as script or document.
 * Anything not listed is served as opaque bytes, and nosniff keeps it so.
 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  wasm: 'application/wasm',
};

export function contentTypeFor(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return CONTENT_TYPES[extension] ?? 'application/octet-stream';
}

/**
 * `standard` gives each app a real origin (`b4m-app://<appId>`) for storage and `'self'`;
 * `secure` makes it a secure context; `supportFetchAPI` lets an app fetch its own files under
 * `connect-src 'self'`. Not `bypassCSP`, not `corsEnabled`: nothing reads across apps.
 * Declared with every other scheme (main/privilegedSchemes.ts).
 */
export const INSTALLED_APP_PRIVILEGED_SCHEME: CustomScheme = {
  scheme: APP_URL_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true },
};

/**
 * What an app session may request at all: its own origin, and the in-page `data:`/`blob:` URLs
 * the CSP already admits. Everything else is cancelled before it leaves the session.
 */
export function isAllowedAppRequest(appId: AppId, url: string): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:')) return true;
  return appIdFromUrl(url) === appId;
}

export type AppRequestHandlerDeps = {
  /** The bundle the app's window is running, or null when none is verified for it right now. */
  activeBundle(appId: AppId): VerifiedAppBundle | null;
  readFile(bundle: VerifiedAppBundle, path: string): Promise<AppBundleFileRead>;
};

/**
 * Serve `b4m-app://<appId>/<path>` for ONE app's session. The request's own host must be that
 * app: a session never serves another app's files, whatever URL it is asked for.
 */
export function createAppRequestHandler(
  appId: AppId,
  deps: AppRequestHandlerDeps
): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed');
    if (appIdFromUrl(request.url) !== appId) return plain(404, 'Not found');

    const bundle = deps.activeBundle(appId);
    if (!bundle) return plain(404, 'Not found');

    const path = bundlePathOf(request.url, bundle);
    if (path === null) return plain(404, 'Not found');

    const read = await deps.readFile(bundle, path);
    switch (read.status) {
      case 'not_found':
        return plain(404, 'Not found');
      case 'corrupt':
        return plain(500, 'Bundle file failed verification');
      // Whole files only. Range requests (seeking in large media) would be answered here, from
      // the verified bytes, with 206 and Content-Range.
      case 'ok':
        return new Response(request.method === 'HEAD' ? null : read.bytes, {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            'Content-Security-Policy': cspFor(bundle),
            'Content-Type': contentTypeFor(path),
          },
        });
    }
  };
}

/**
 * The bundle path a request names, or null when it names none: its URL pathname (which the URL
 * parser has already resolved `.`/`..` and `%2e` segments in) percent-decoded, since the parser
 * encodes some characters a bundle path may hold, without the leading slash. An encoded separator
 * is refused rather than decoded into one, and the result must be a valid bundle path. The
 * origin root is the entry.
 */
function bundlePathOf(url: string, bundle: VerifiedAppBundle): string | null {
  const { pathname } = new URL(url);
  if (pathname === '/') return bundle.descriptor.manifest.entry;
  if (/%(2f|5c)/i.test(pathname)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice(1));
  } catch {
    return null;
  }
  return AppBundlePathSchema.safeParse(decoded).success ? decoded : null;
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': INSTALLED_APP_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function plain(status: number, body: string): Response {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
}
