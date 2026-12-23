import { NextResponse } from 'next/server';
import { resolvePyodideMirrorOrigin } from '@client/app/utils/pyodideDistribution';
import {
  CLOUDFRONT_VIEWER_JA4_HEADER,
  getTrustedHeaderClientIp,
} from '@bike4mind/server-utils/utils/trustedClientIpHeaders';
import {
  resolveFilesOrigin,
  resolveObjectStoreOrigin,
  resolveStatusSiteOrigin,
  resolveWhatsNewUpstreamOrigin,
} from '@client/server/utils/deploymentMediaOrigins';
import type { NextRequest } from 'next/server';
import { allowsUsercontentRequest } from '@bike4mind/server-utils/utils/usercontentRequest';
import { HOP_PARAM } from '@bike4mind/server-utils/lib/hopNames';
import { CAMPAIGN_WEB_VERSION_PATH } from '@bike4mind/server-utils/email/campaignWebVersion';
import { redactTokenPath } from './server/middlewares/requestLogUrl';
import { SHELL_SCRIPT_HASHES, shellScriptHashSources } from './server/csp/shellScriptHashes';

// Blocks path traversal and null-byte injection before reaching the ISR cache layer (#7190)
const PATH_TRAVERSAL_PATTERN = /(\.\.[/\\])|([/\\]\.\.)|(\.\.%2[fF])|(%2[fF]\.\.)/;
const NULL_BYTE_PATTERN = /%00|\0/;
const BACKSLASH_PATTERN = /\\/;
// Must match the filenames scripts/copy-pdf-worker.mjs writes: versioned and legacy unversioned.
const PDF_WORKER_PATH = /^\/pdf\.worker(-\d+\.\d+\.\d+)?\.min\.mjs$/;
const SIGNED_FILE_CONTENT_PATH = /^\/api\/files\/[^/]+\/content$/;
// Exactly one token segment, as the next.config rewrite matches; a deeper path falls to the SPA and keeps the app headers.
// Case-sensitive because the deployed rewrite is: a mixed-case prefix never reaches the handler's own headers.
const EMAIL_WEB_VERSION_REWRITE_PATH = new RegExp(`^${CAMPAIGN_WEB_VERSION_PATH}/[^/]+$`);
const EMAIL_WEB_VERSION_ANY_CASE_PATH = new RegExp(`^${CAMPAIGN_WEB_VERSION_PATH}/([^/]+)$`, 'i');
const EMAIL_WEB_VERSION_API_PATH = new RegExp(`^/api${CAMPAIGN_WEB_VERSION_PATH}/[^/]+$`);
const isEmailWebVersionPath = (pathname: string) =>
  EMAIL_WEB_VERSION_REWRITE_PATH.test(pathname) || EMAIL_WEB_VERSION_API_PATH.test(pathname);

// Stamped by the router's viewer-request function on every request it forwards; must stay in
// sync with ORIGIN_VERIFY_HEADER in infra/router.ts. ORIGIN_VERIFY_SECRET is set only on
// deployed stages (infra/web.ts), so self-host, local dev and tests are not gated.
const ORIGIN_VERIFY_HEADER = 'x-b4m-origin-verify';
const CSP_REPORT_PATH = '/api/csp-report';
// Pages that render their own HTML per path (link-preview tags), so their inline scripts are not in
// the build-time hash set of the prebuilt shell.
const OWN_HTML_PATH = /^\/status\/(incidents|products)\//;

const NEXT_ACTION_HEADER = 'next-action';

// Never the raw x-forwarded-for: its leftmost token is client-controlled on every deploy, so a
// [SECURITY] line would record whatever source the attacker chose.
function logSourceIp(request: NextRequest): string {
  return getTrustedHeaderClientIp(name => request.headers.get(name)) ?? 'unknown';
}

// Hand-rolled constant-time compare so this does not depend on node:crypto in the proxy runtime.
function originVerified(request: NextRequest, secret: string): boolean {
  const value = request.headers.get(ORIGIN_VERIFY_HEADER) ?? '';
  if (value.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) diff |= value.charCodeAt(i) ^ secret.charCodeAt(i);
  return diff === 0;
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const rawUrl = request.url;

  if (
    !allowsUsercontentRequest(
      request.headers.get('host') ?? request.nextUrl.host ?? request.nextUrl.hostname,
      pathname,
      request.method,
      process.env.SERVER_DOMAIN ?? ''
    )
  ) {
    return new NextResponse('Not found', { status: 404 });
  }

  // Blocks direct calls to the public server function URL, which would bypass the WAF and the
  // CloudFront-stamped client IP headers.
  const originSecret = process.env.ORIGIN_VERIFY_SECRET;
  if (originSecret && !originVerified(request, originSecret)) {
    console.warn(`[SECURITY] Blocked direct-origin request: ${request.method} ${redactTokenPath(pathname)}`);
    return new NextResponse('Forbidden', { status: 403 });
  }

  if (
    PATH_TRAVERSAL_PATTERN.test(pathname) ||
    PATH_TRAVERSAL_PATTERN.test(rawUrl) ||
    NULL_BYTE_PATTERN.test(pathname) ||
    NULL_BYTE_PATTERN.test(rawUrl) ||
    BACKSLASH_PATTERN.test(pathname)
  ) {
    console.warn(
      `[SECURITY] Blocked path traversal attempt: ${request.method} ${redactTokenPath(pathname)} from ${logSourceIp(request)}`
    );
    return new NextResponse('Bad Request', { status: 400 });
  }

  // Block malformed URL encoding before Next.js route matcher throws DecodeError.
  // The route matcher calls decodeURIComponent() on each extracted path param. Paths
  // containing sequences like %25 (encoded %) decode to bare % signs which, if followed
  // by non-hex characters, cause a URIError. We simulate a double-decode to proactively
  // catch these cases: if decoding the pathname and then decoding the result throws,
  // the URL is malformed and should be rejected.
  try {
    const decoded = decodeURIComponent(pathname);
    decodeURIComponent(decoded);
  } catch {
    console.warn(
      `[SECURITY] Blocked malformed URL encoding: ${request.method} ${redactTokenPath(pathname)} from ${logSourceIp(request)}`
    );
    return new NextResponse('Bad Request', { status: 400 });
  }

  // The app defines no server actions, so a Next-Action header is only ever scanner traffic. Next
  // answers an unknown action with a text/plain error, which the app-page runtime turns into a 500
  // invariant for RSC requests (vercel/next.js#97568). Remove this guard if server actions are ever
  // introduced. Sits after the [SECURITY] guards so probes that also trip them are still logged.
  if (request.headers.has(NEXT_ACTION_HEADER)) {
    return new NextResponse('Not found', { status: 404 });
  }

  // The token is case-sensitive, so only the prefix is normalized.
  const anyCaseWebVersion = EMAIL_WEB_VERSION_ANY_CASE_PATH.exec(pathname);
  if (anyCaseWebVersion && !EMAIL_WEB_VERSION_REWRITE_PATH.test(pathname)) {
    const target = new URL(request.url);
    target.pathname = `${CAMPAIGN_WEB_VERSION_PATH}/${anyCaseWebVersion[1]}`;
    return NextResponse.redirect(target, 308);
  }

  // Strip the origin secret before route handlers see it, so nothing that logs headers leaks it.
  let response: NextResponse;
  if (originSecret) {
    const headers = new Headers(request.headers);
    headers.delete(ORIGIN_VERIFY_HEADER);
    if (process.env.B4M_SELF_HOST === 'true') headers.delete(CLOUDFRONT_VIEWER_JA4_HEADER);
    response = NextResponse.next({ request: { headers } });
  } else if (request.headers.has(CLOUDFRONT_VIEWER_JA4_HEADER)) {
    // Without origin verification a direct client can supply this observation header.
    const headers = new Headers(request.headers);
    headers.delete(CLOUDFRONT_VIEWER_JA4_HEADER);
    response = NextResponse.next({ request: { headers } });
  } else {
    response = NextResponse.next();
  }

  // Define Content Security Policy
  // blob: is required by Voice v2 (ElevenLabs Conversational AI loads its
  // AudioWorklet processors from blob: URLs at runtime). It must be on script-src,
  // NOT worker-src: per CSP, Worklet module scripts (incl. AudioWorklet.addModule)
  // are governed by script-src — worklets are script execution contexts, not
  // Workers — so worker-src blob: alone does not cover them. Without script-src
  // blob: the worklet load is refused and the voice call cannot start.
  // Note: both HTML and React artifact iframes now load from Next.js API routes
  // (/api/artifact-sandbox and /api/react-artifact-sandbox, #9403) that set their OWN
  // per-response CSP, rather than blob: URLs. Chrome applies the blob creator's CSP to
  // blob-URL iframe content, which previously forced https: into the global style-src;
  // routing both artifact types through real routes removes that coupling, so the global
  // style-src no longer needs the blanket https: wildcard.
  // 'unsafe-inline' remains in BOTH script-src and style-src. Nonce-based CSP is not
  // viable in this architecture: the SPA shell is statically prerendered (force-static in
  // app/layout.tsx and app/(spa)/page.tsx) and served from the CDN cache, so this
  // middleware can set a per-request nonce header but cannot stamp that nonce into the
  // already-cached static HTML body. MUI Joy (Emotion) also injects <style> tags at
  // runtime as components mount, which build-time hashes cannot enumerate or cover.
  // Removing 'unsafe-inline' would require rendering the shell per-request (losing the
  // CDN full-page cache and adding Lambda latency on the hottest path) just to close the
  // lower-severity style-src gap while script-src inline would remain.
  // Decision (#8628): accepted risk. Exploiting style-src inline requires a separate
  // HTML-injection sink, and the high-value CSP controls are already in place
  // (object-src 'none', base-uri 'self', frame-ancestors 'self', form-action 'self',
  // scoped host allowlists rather than blanket wildcards). #8512 was the prior CSP
  // hardening pass (removed 'unsafe-eval' + blanket https:). Revisit only if the shell
  // moves to per-request dynamic rendering, at which point fix script-src and style-src
  // together via a single nonce wired through AppRouterCacheProvider (Emotion cache).
  // Next.js/Turbopack dev mode compiles + evaluates modules via eval() (HMR + React
  // debug callstacks), so 'unsafe-eval' is required for local `sst dev` / `next dev`.
  // Without it the SPA shell's CSP blocks eval → React dev breaks → e.g. post-login
  // client handling fails ("Sign-in couldn't complete"). NEVER in prod — the #8512
  // hardening pass deliberately removed 'unsafe-eval' from the built CSP; this re-adds
  // it ONLY when NODE_ENV === 'development' (not 'production', not 'test').
  const devUnsafeEval = process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : '';
  // A dedicated worker is governed by its own response's CSP, and where this proxy serves the pdf.js
  // worker (dev, self-host) that is this policy. 'wasm-unsafe-eval' lets it compile its wasm image
  // decoders (PdfViewer's wasmUrl) instead of falling back to slow JS ones; it permits no JS eval
  // and is scoped to the worker so the app shell's script-src stays unchanged. Hosted stages serve
  // the worker from S3 with no CSP; a CSP added there would also need 'wasm-unsafe-eval'.
  const wasmUnsafeEval = PDF_WORKER_PATH.test(pathname) ? " 'wasm-unsafe-eval'" : '';
  // Reddit ads pixel (consent-deferred, see app/utils/redditPixel.ts): script from
  // www.redditstatic.com, pixel config fetch from pixel-config.reddit.com, and the
  // conversion beacon (rp.gif) to alb.reddit.com — the latter goes in both img-src
  // and connect-src since the pixel may use either transport.
  const scriptSrcHosts =
    'blob: https://accounts.google.com https://js.stripe.com https://apis.google.com https://cdn.jsdelivr.net https://www.googletagmanager.com https://www.redditstatic.com https://connect.facebook.net https://challenges.cloudflare.com';
  const scriptSrcPolicy = `'self' 'unsafe-inline'${wasmUnsafeEval}${devUnsafeEval} ${scriptSrcHosts}`;
  const styleSrcPolicy = `'self' 'unsafe-inline'`;

  // The shared-dev stage's files subdomain, derived from the account-tied SERVER_DOMAIN with
  // no brand fallback (#9310/#9306); empty on every other stage or when unconfigured.
  const filesOrigin = resolveFilesOrigin(process.env.SERVER_DOMAIN, process.env.SEED_STAGE_NAME);
  const filesHost = filesOrigin ? ` ${filesOrigin}` : '';

  // Operator blog host for the optional blog-integration feature, driven by the same
  // NEXT_PUBLIC_BLOG_HOST config the client uses (open-core #9392); no brand fallback, empty
  // when unconfigured so a fork's CSP never allow-lists a personal blog domain. Removing this
  // would block the blog image-upload/presign requests, so it must track the configured host.
  //
  // Defense-in-depth: NEXT_PUBLIC_BLOG_HOST is an operator-controlled build-time repo variable
  // (not user input), but a malformed value (whitespace or a literal ';') would inject extra
  // CSP directives. Validate it parses as a single https origin and normalize to `url.origin`
  // (scheme://host[:port], no path/query) before interpolating; warn loudly + omit on misconfig
  // rather than silently corrupting the CSP header.
  const rawBlogHost = process.env.NEXT_PUBLIC_BLOG_HOST;
  let blogHost = '';
  if (rawBlogHost) {
    try {
      if (/[\s;]/.test(rawBlogHost)) throw new Error('contains whitespace or ";"');
      const u = new URL(rawBlogHost);
      if (u.protocol !== 'https:') throw new Error(`must be https (got ${u.protocol})`);
      blogHost = ` ${u.origin}`;
    } catch (e) {
      console.warn(
        `[csp] ignoring invalid NEXT_PUBLIC_BLOG_HOST "${rawBlogHost}": ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  // Optional self-host Pyodide mirror (PYODIDE_BASE_URL) for offline Python artifacts. When set to
  // a non-self origin, its pyodide.js loads via script-src and its wasm/data assets fetch via
  // connect-src, so the origin is allow-listed in both. The default CDN origin is already listed
  // on both lists here. Resolution/validation is shared with /api/pyodide-sandbox, which must
  // allow-list the SAME origin in the sandbox CSP - see pyodideDistribution.ts.
  const mirrorOrigin = resolvePyodideMirrorOrigin(process.env.PYODIDE_BASE_URL);
  const pyodideHost = mirrorOrigin ? ` ${mirrorOrigin}` : '';

  // Inline location-map tiles (TILE_URL in app/components/Session/LocationMap.tsx). In both img-src
  // and connect-src because the service worker's image runtime cache re-fetches <img> loads, and a
  // fetch from the worker is checked against connect-src.
  const mapTileHost = ' https://tile.openstreetmap.org';
  const objectStoreOrigin = resolveObjectStoreOrigin(process.env.S3_PRESIGN_ENDPOINT);
  const objectStoreHost = objectStoreOrigin ? ` ${objectStoreOrigin}` : '';
  // Upstream release notes play their uploaded videos from the upstream's own media route. connect-src
  // too, for the service worker's re-fetch (see mapTileHost).
  const whatsNewUpstreamOrigin = resolveWhatsNewUpstreamOrigin(process.env.WHATS_NEW_FEED_URL);
  const whatsNewUpstreamHost = whatsNewUpstreamOrigin ? ` ${whatsNewUpstreamOrigin}` : '';
  // ElevenLabs voice preview clips (Studio's voice list) come from regional hosts such as
  // api.us.elevenlabs.io. connect-src too, for the service worker's re-fetch (see mapTileHost).
  const elevenLabsHost = ' https://*.elevenlabs.io';
  // The desktop download page reads its latest release from the GitHub API (app/utils/desktopReleases.ts).
  const desktopReleasesApiHost = ' https://api.github.com';
  // Social post thumbnails. video.bsky.app redirects every poster frame to video.cdn.bsky.app and CSP
  // checks each redirect hop; Facebook's per-region edge hosts are why fbcdn.net is a wildcard.
  // connect-src too, for the service worker's re-fetch (see mapTileHost).
  const socialImageHosts =
    ' https://cdn.bsky.app https://video.bsky.app https://video.cdn.bsky.app https://*.fbcdn.net https://i.ytimg.com';
  // Source chip favicons: google.com/s2/favicons redirects to a t*.gstatic.com host and CSP checks
  // each redirect hop. connect-src too, for the service worker's re-fetch (see mapTileHost).
  const gstaticHost = ' https://*.gstatic.com';
  // Newsletter images are hosted on the marketing site. The admin Email Marketing previews render the
  // email in a srcdoc iframe, which inherits this policy, so the host has to be in img-src here.
  const newsletterAssetHost = ' https://bike4mind.com';
  // With a status site the in-app status page and banner fetch its /data/v1 files.
  const statusSiteOrigin = resolveStatusSiteOrigin(process.env.NEXT_PUBLIC_STATUS_PAGE_URL);
  const statusSiteHost = statusSiteOrigin ? ` ${statusSiteOrigin}` : '';

  const cspHeader = `
    default-src 'self';
    script-src ${scriptSrcPolicy}${pyodideHost};
    style-src ${styleSrcPolicy};
    img-src 'self' blob: data: https://*.amazonaws.com https://www.google.com${gstaticHost} https://*.cloudfront.net${filesHost}${blogHost} https://avatars.githubusercontent.com https://*.google-analytics.com https://alb.reddit.com https://www.facebook.com${newsletterAssetHost}${mapTileHost}${socialImageHosts}${objectStoreHost}${whatsNewUpstreamHost};
    font-src 'self' https://fonts.gstatic.com https://fonts.googleapis.com data:;
    connect-src 'self' https://*.amazonaws.com wss://*.amazonaws.com https://*.googleapis.com https://*.google.com https://api.bigdatacloud.net https://*.anthropic.com https://*.mail.anthropic.com https://*.stripe.com ws://localhost:* wss://localhost:* http://127.0.0.1:48732 http://localhost:48732 https://*.openai.com https://*.cloudfront.net${filesHost}${blogHost} https://cdn.jsdelivr.net${pyodideHost} https://*.google-analytics.com https://pixel-config.reddit.com https://alb.reddit.com https://www.facebook.com https://challenges.cloudflare.com${elevenLabsHost} wss://*.elevenlabs.io https://*.livekit.cloud wss://*.livekit.cloud${desktopReleasesApiHost}${mapTileHost}${gstaticHost}${socialImageHosts}${objectStoreHost}${whatsNewUpstreamHost}${statusSiteHost};
    frame-src 'self' blob: https://challenges.cloudflare.com https://accounts.google.com https://js.stripe.com https://hooks.stripe.com https://docs.google.com https://drive.google.com https://sheets.google.com https://slides.google.com https://forms.google.com https://www.youtube-nocookie.com;
    object-src 'none';
    media-src 'self' blob: https://*.amazonaws.com https://*.cloudfront.net${filesHost} https://*.googleapis.com${elevenLabsHost}${objectStoreHost}${whatsNewUpstreamHost};
    base-uri 'self';
    frame-ancestors 'self';
    form-action 'self';
    worker-src 'self' blob:;
  `
    .replace(/\s{2,}/g, ' ')
    .trim();
  // The enforced script-src with the prebuilt shell's inline scripts allowed by hash instead of
  // 'unsafe-inline' (server/csp/shellScriptHashes.ts), sent report-only: it blocks nothing and
  // reports what it would block to CSP_REPORT_PATH. It carries only script-src, and worker-src,
  // which would otherwise fall back to script-src, so other directives the enforced policy already
  // applies do not report twice. 'unsafe-eval' is allowed for the same reason: the enforced policy
  // already blocks eval, and a dependency probes for it on every page load. 'report-sample' puts
  // the start of a blocked inline script in the report. Only a production build carries the hashes.
  // Not sent on self-host: it adds about 1.3 KB to response headers that are already near 4 KB,
  // a common reverse-proxy header buffer size (nginx's proxy_buffer_size default).
  const shellReportOnlyPolicy =
    process.env.NODE_ENV === 'production' && process.env.B4M_SELF_HOST !== 'true'
      ? `script-src 'self' ${shellScriptHashSources(SHELL_SCRIPT_HASHES)} 'unsafe-eval' 'report-sample'${wasmUnsafeEval} ${scriptSrcHosts}${pyodideHost}; worker-src 'self' blob:; report-uri ${CSP_REPORT_PATH};`
      : undefined;

  // CSP and HTML-only headers are meaningless on JSON API responses and add ~1KB overhead
  // per call. Browsers do not enforce CSP on non-HTML content types.
  //
  // `/p/*` is excluded too: it rewrites to /api/publish/serve, which sets its OWN
  // strict per-response CSP (bundles: inline <script> stripped + script-src locked
  // to blessed libs; assets + reply/fabfile viewers: script-src 'none'). Applying
  // the global app CSP here would conflict with and weaken that artifact policy.
  // The HTML artifact sandbox follows the same pattern: /api/artifact-sandbox sets
  // its own resource allowlist and connect-src 'none'.
  // `/uc/*` (Approach B, #9383) is the per-artifact isolated-origin bundle: it must
  // be EXCLUDED too — it sets its own CSP, and the global `X-Frame-Options: SAMEORIGIN`
  // here would BLOCK the app-origin wrapper from framing the cross-origin usercontent
  // bundle. Its own `frame-ancestors` (scoped to the app host) is the correct control.
  // `/a/*` (no-sign-in share links) rewrites to the same serve handler and likewise
  // sets its own per-response CSP for the sandboxed bundle - the global app CSP would
  // weaken/break it, so exclude it here too.
  // `/o/*` (an organization's public feed) sets its own script-free CSP.
  // `/embed/*` (public embeddable chat widget) rewrites to /api/embed/serve, which
  // sets its own CSP whose frame-ancestors comes from the embed key's allowedOrigins.
  // The global CSP would clobber that, and `X-Frame-Options: SAMEORIGIN` would block
  // the external framing the feature exists for. Middleware matches the PRE-rewrite
  // path, hence `/embed/` here; `/api/embed/*` is already covered by the `/api/` line.
  // `/email/view/<token>` (a campaign's web version) rewrites to /api/email/view, which sets a CSP for
  // untrusted email HTML and its own Referrer-Policy (webVersionPageHeaders).
  if (
    !pathname.startsWith('/api/') &&
    !pathname.startsWith('/p/') &&
    !pathname.startsWith('/uc/') &&
    !pathname.startsWith('/a/') &&
    !pathname.startsWith('/o/') &&
    !pathname.startsWith('/embed/') &&
    !isEmailWebVersionPath(pathname)
  ) {
    response.headers.set('Content-Security-Policy', cspHeader);
    if (shellReportOnlyPolicy && !OWN_HTML_PATH.test(pathname)) {
      response.headers.set('Content-Security-Policy-Report-Only', shellReportOnlyPolicy);
    }
    response.headers.set('X-Frame-Options', 'SAMEORIGIN');
    response.headers.set('X-XSS-Protection', '1; mode=block');
    // HYDRA-007: Restrict browser features. Use `(self)` not `()` for features
    // the app uses (mic for Voice v2 / ElevenLabs Conversational AI, geolocation
    // for profile) — `()` blocks the app itself, not just third-party iframes.
    response.headers.set('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(self), payment=()');
  }

  // Transport-level headers apply to all routes including API.
  response.headers.set('X-Content-Type-Options', 'nosniff');
  // `/a/*` share links set their own `Referrer-Policy: no-referrer` (the token must not
  // leak via Referer on author outbound links) - don't clobber it with the app default.
  // `/embed/*` likewise: its URL carries the embed key in the query string.
  // The signed file content route's URL carries a signed capability and it sets its own no-referrer.
  // A verified-hop landing carries a single-use token in its query until the page takes it off the
  // URL at bootstrap (visitBeacon.ts). `strict-origin` keeps it out of the Referer of everything the
  // page requests before then, same-origin requests included, which the default would send in full.
  if (
    !pathname.startsWith('/a/') &&
    !pathname.startsWith('/embed/') &&
    !isEmailWebVersionPath(pathname) &&
    !SIGNED_FILE_CONTENT_PATH.test(pathname)
  ) {
    response.headers.set(
      'Referrer-Policy',
      request.nextUrl.searchParams.has(HOP_PARAM) ? 'strict-origin' : 'strict-origin-when-cross-origin'
    );
  }
  if (!request.nextUrl.hostname.includes('localhost')) {
    // preload omitted until subdomain audit confirms all *.bike4mind.com subdomains
    // (preview envs, internal tools) are HTTPS-only — preload list inclusion is permanent.
    response.headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  }

  return response;
}

// Apply proxy to all routes
export const config = {
  matcher: ['/:path*'],
};
