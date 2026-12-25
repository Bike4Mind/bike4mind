import type { CustomScheme } from 'electron';
import { AppBundlePathSchema } from '@bike4mind/common';
import { TOWN_ORIGIN, TOWN_SCHEME } from '@shared/town';
import { contentTypeFor } from '../apps/appProtocol';
import type { TownBundle, TownFileRead } from './TownBundleStore';
import { RESET_DONE_PATH, RESET_PAGE, RESET_SCRIPT, RESET_SCRIPT_PATH } from './townStorageReset';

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
  /** The verified bundle for the signed-in account, or null when there is none to serve. */
  activeBundle(): TownBundle | null;
  readFile(bundle: TownBundle, path: string): Promise<TownFileRead>;
  /** Set while the origin still holds another account's storage: nothing of the bundle is served until it resolves. */
  storageReset(): (() => Promise<void>) | null;
};

/** Serve `b4m-town://app/<path>`: files the active manifest lists, and nothing else. */
export function createTownRequestHandler(deps: TownProtocolDeps): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed');
    const bundle = deps.activeBundle();
    const finishReset = bundle && deps.storageReset();
    if (finishReset) return resetAnswer(request.url, finishReset);
    const path = bundle && bundlePathOf(request.url, bundle);
    if (!bundle || path === null) return plain(404, 'Not found');
    const read = await deps.readFile(bundle, path);
    if (read.status === 'not_found') return plain(404, 'Not found');
    if (read.status === 'corrupt') return plain(500, 'Bundle file failed verification');
    return new Response(request.method === 'HEAD' ? null : read.bytes, {
      status: 200,
      headers: { ...HEADERS, 'Content-Type': contentTypeFor(path) },
    });
  };
}

async function resetAnswer(url: string, finish: () => Promise<void>): Promise<Response> {
  const { protocol, host, pathname } = new URL(url);
  if (`${protocol}//${host}` !== TOWN_ORIGIN) return plain(404, 'Not found');
  if (pathname === '/') return answer(RESET_PAGE, 'text/html; charset=utf-8');
  if (pathname === RESET_SCRIPT_PATH) return answer(RESET_SCRIPT, 'text/javascript; charset=utf-8');
  if (pathname !== RESET_DONE_PATH) return plain(404, 'Not found');
  await finish();
  return plain(200, 'ok');
}

/** The same rules as an installed app's paths (main/apps/appProtocol.ts); the origin root is the entry. */
function bundlePathOf(url: string, bundle: TownBundle): string | null {
  // Not URL.origin: Node's parser answers "null" for a scheme it does not know.
  const { protocol, host, pathname } = new URL(url);
  if (`${protocol}//${host}` !== TOWN_ORIGIN) return null;
  if (pathname === '/') return bundle.manifest.entry;
  if (/%(2f|5c)/i.test(pathname)) return null;
  try {
    const decoded = decodeURIComponent(pathname.slice(1));
    return AppBundlePathSchema.safeParse(decoded).success ? decoded : null;
  } catch {
    return null;
  }
}

function answer(body: string, type: string, status = 200): Response {
  return new Response(body, { status, headers: { ...HEADERS, 'Content-Type': type } });
}

const plain = (status: number, body: string) => answer(body, 'text/plain; charset=utf-8', status);
