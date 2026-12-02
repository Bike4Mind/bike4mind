import { appIdFromUrl, type AppId } from '@bike4mind/common';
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
 * `standard` gives each app a real origin (`b4m-app://<appId>`) for storage and `'self'`;
 * `secure` makes it a secure context; `supportFetchAPI` lets an app fetch its own files under
 * `connect-src 'self'`. Not `bypassCSP`, not `corsEnabled`: nothing reads across apps.
 */
export const INSTALLED_APP_SCHEME_PRIVILEGES = { standard: true, secure: true, supportFetchAPI: true } as const;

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
      case 'ok':
        return new Response(request.method === 'HEAD' ? null : read.bytes, {
          status: 200,
          headers: { ...SECURITY_HEADERS, 'Content-Type': read.file.content_type },
        });
    }
  };
}

/**
 * The bundle path a request names: its URL pathname percent-decoded (the URL parser encodes some
 * characters a bundle path may hold), without the leading slash. The origin root is the entry.
 */
function bundlePathOf(url: string, bundle: VerifiedAppBundle): string | null {
  const { pathname } = new URL(url);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const path = decoded.replace(/^\//, '');
  return path === '' ? bundle.descriptor.manifest.entry : path;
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
