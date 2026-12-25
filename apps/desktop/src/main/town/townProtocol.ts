import type { CustomScheme } from 'electron';
import { AppBundlePathSchema } from '@bike4mind/common';
import { TOWN_SCHEME } from '@shared/town';
import { contentTypeFor } from '../apps/appProtocol';
import type { TownFileRead } from './TownBundleStore';
import type { ActiveTownPage } from './TownService';

/**
 * The policy every town document is served with: its own origin or nothing, no remote host and no
 * eval. A header, not a meta tag, so nothing the bundle ships can loosen it. `form-action 'none'`
 * is what makes the frame's `allow-forms` safe: a submit event fires and no form ever posts.
 */
export const TOWN_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/**
 * `standard` gives the page a real origin for storage and `'self'`; `stream` lets audio elements
 * play from it. Not `bypassCSP`, not `corsEnabled`. Declared with every other scheme
 * (main/privilegedSchemes.ts).
 */
export const TOWN_PRIVILEGED_SCHEME: CustomScheme = {
  scheme: TOWN_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
};

const HEADERS = {
  'Content-Security-Policy': TOWN_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
};

type TownProtocolDeps = {
  activePage(): ActiveTownPage | null;
  readFile(active: ActiveTownPage, path: string): Promise<TownFileRead>;
};

/** Serve only the current account's origin and the files listed by its active bundle. */
export function createTownRequestHandler(deps: TownProtocolDeps): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed');
    const head = request.method === 'HEAD';
    const active = deps.activePage();
    const path = active && bundlePathOf(request.url, active);
    if (!active || path === null) return plain(404, 'Not found', head);
    const read = await deps.readFile(active, path);
    if (deps.activePage()?.page !== active.page || read.status === 'not_found') return plain(404, 'Not found', head);
    if (read.status === 'corrupt') return plain(500, 'Bundle file failed verification', head);
    return new Response(head ? null : read.bytes, {
      status: 200,
      headers: { ...HEADERS, 'Content-Type': contentTypeFor(path) },
    });
  };
}

/** The same rules as an installed app's paths (main/apps/appProtocol.ts); the origin root is the entry. */
function bundlePathOf(url: string, { page, bundle }: ActiveTownPage): string | null {
  // Node reports a null URL.origin for custom schemes.
  const { protocol, host, pathname } = new URL(url);
  if (`${protocol}//${host}` !== page.origin) return null;
  if (pathname === '/') return bundle.manifest.entry;
  if (/%(2f|5c)/i.test(pathname)) return null;
  try {
    const decoded = decodeURIComponent(pathname.slice(1));
    return AppBundlePathSchema.safeParse(decoded).success ? decoded : null;
  } catch {
    return null;
  }
}

function plain(status: number, body: string, head = false): Response {
  return new Response(head ? null : body, {
    status,
    headers: { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
