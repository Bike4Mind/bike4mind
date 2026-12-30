import { ApiKeyScope } from '@bike4mind/common';
import {
  OFFICIAL_BAR_HEIGHT_PX,
  OFFICIAL_BYLINE_CSS,
  loadOfficialByline,
  officialLogoOrigin,
  renderOfficialByline,
  type OfficialByline,
} from '@server/services/publish/officialByline';
import { recordPublishedArtifactView } from '@bike4mind/database/models/content/recordPublishedArtifactView';
import { recordVerifiedView } from '@server/services/publish/recordVerifiedView';
import { isCrawlerUserAgent } from '@server/services/publish/isCrawlerUserAgent';
import {
  currentPublishedIndexKey,
  downloadPublishedIndex,
} from '@bike4mind/server-utils/services/publish/currentIndex';
import { ANY_URL_CONNECTION_ALLOWLIST } from '@server/artifacts/connectionAllowlist';
import { baseApi } from '@server/middlewares/baseApi';
import { apiKeyAuth } from '@server/middlewares/apiKeyAuth';
import { optionalJwtAuth } from '@server/middlewares/optionalJwtAuth';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import type { Request, Response, NextFunction } from 'express';
import { marked } from 'marked';
import type { Types } from 'mongoose';
import { getPublishedArtifactsStorage } from '@bike4mind/server-utils/utils/storage/index';
import {
  PublishedArtifact,
  liveShareTokens,
  shareTokenFilter,
  type PublishedArtifactShareToken,
} from '@bike4mind/database';
import {
  buildPublishUrlPath,
  checkShareGrant,
  checkVisibility,
  collectInlineAssets,
  defaultShareImage,
  loadLivePublisher,
  prepareShareMeta,
  prepareShareTokenMeta,
  recordGatedView,
  renderBundleLoaderShell,
  renderSandboxedBundle,
  encodeBundlePath,
  isBundlePagePath,
  stripToText,
  type PublishUser,
  type SandboxAsset,
  type ShareImage,
  type ShareMetaOutput,
} from '@server/services/publish';
import {
  ANNOTATION_ANCHOR_TEXT_MAX,
  parseShareImageUrl,
  stripSearchResultCardFences,
  type CitableSource,
} from '@bike4mind/common';
import { getClientIp } from '@bike4mind/server-utils/utils/ip';
import { findPostByFormerAddress } from '@server/services/publish/formerAddress';
import { sendLinkNotFound } from '@server/services/publish/sendLinkNotFound';
import { parsePublishPath } from '@server/services/publish/parsePublishPath';
import { HASH_BRIDGE_JS } from '@bike4mind/server-utils/services/publish/fragmentNav';
import {
  BUFFERED_FILE_MAX_BYTES,
  SIGNED_LINK_TTL_SECONDS,
  bufferedContentType,
  isRedirectedFetchDest,
  mediaLinkTtlSeconds,
  inlineTypeFor,
  isStreamedFile,
} from '@bike4mind/server-utils/services/publish/signedFiles';
import { gateProofSecondsLeft, requestHasGateProof } from '@bike4mind/server-utils/services/publish/publishGateToken';
import { makeBundleFileSigner } from '@server/services/publish/resolveBundleDownload';
import { renderPassphraseShell } from '@server/services/publish/renderPassphraseShell';
import { injectSignupGateBridge } from '@server/services/publish/signupGateBridge';
import { PUBLISH_HOST } from '@bike4mind/server-utils/services/publish/validateBundle';
import { displayReplyTitleFromBasis, replyTitleBasis, type ReplyTitleBasis } from '@server/services/publish/plainTitle';
import {
  buildBundleScriptSrc,
  escapeHtml,
  resolveDocOrigin,
  sanitizeRenderedHtml,
  usercontentHostFor,
  publicIdFromUsercontentHost,
  isAppWrapperHost,
  isUsercontentHost,
  VIEWER_SANDBOX,
} from '@bike4mind/server-utils/services/publish/viewerSecurity';
import {
  buildShareFooterHtml,
  pickSharedByName,
  buildSignupGateHtml,
  hasShareFooterCardHtml,
  hasSignupGateHtml,
  replaceSignupGateHtml,
  shouldShowSignupGate,
  holdShareFooterCtaBeforeGate,
  stripSignupGateHtml,
} from '@client/app/utils/shareFooter';
import { getOpenSignupStarterCredits } from '@server/utils/starterCredits';
import { hasQualifyingSocialParty } from '@server/services/gears/socialParty';
// Use require for all Prism imports so ESM/CJS interop can't split the singleton:
// language component files call require('../prism-core') and must get the exact same
// object reference that our highlight calls use.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Prism = require('prismjs') as typeof import('prismjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('prismjs/components/prism-python');
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('prismjs/components/prism-typescript');
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('prismjs/components/prism-jsx');
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('prismjs/components/prism-tsx');
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('prismjs/components/prism-json');
import {
  EXPORT_CONTENT_TYPE,
  buildExportActionsHtml,
  buildMarkdownExport,
  exportFilename,
  exportFormatsFor,
  exportHref,
  parseExportFormat,
  supportsExport,
  type PublishExportFormat,
} from '@client/app/utils/publishExport';
import {
  parseArtifacts,
  parseArtifactsWithFallback,
  type ParsedArtifact,
  type ArtifactParseResult,
} from '@bike4mind/server-utils/app/utils/artifactParser';
import { B4M_HORIZONTAL_LOGO_SVG } from '@client/app/utils/b4mLogo';
import { getBrandName } from '@client/config/general';
import { publishedAuthorShareLink, publishMarketingUrl, type ShareLinkVia } from '@server/referrals/shareLink';
import type { PublishedAs, PublishScopeTier, PublishVisibility } from '@bike4mind/common';

/**
 * A reply's `renderedBody`, with any `b4m_cards` fence stripped, for every surface below that
 * cannot render cards (raw text, markdown/HTML export, the viewer page's own extraction). Not
 * gated on `source.kind` - a fabfile body never contains this fence, so stripping is a no-op.
 */
function replyBodyForExport(artifact: PublishedArtifactLean): string {
  return stripSearchResultCardFences(artifact.renderedBody ?? '', artifact.citables);
}

/**
 * GET /api/publish/serve/[...path] - the public viewer for published artifacts.
 * Mapped to the pretty `/p/*` URL via the rewrite in next.config.mjs. Ported
 * from Polaris Publish v1 via the artifact-publishing blueprint.
 *
 * Unified namespace:
 *   /p/u|pj|o/{scopeId}/{slug}[/asset]  -> hosted HTML bundle
 *   /p/r/{publicId}                     -> published reply (rendered markdown)
 *   /p/f/{publicId}                     -> published fabfile (rendered text)
 *
 * `?export=md|html` on any of the above (and on `/a/<shareToken>`) returns the artifact's
 * CONTENT as an attachment, in the formats that convert faithfully for its kind - see
 * `exportFormatsFor`. It is resolved after the visibility gate, so it is reachable on
 * exactly the paths the page itself is.
 *
 * Bundles are served inside a sandboxed iframe: the `/p/...` HTML response
 * is a minimal trusted wrapper page whose only content is an
 * `<iframe sandbox={VIEWER_SANDBOX} srcdoc=...>` (NO `allow-same-origin`). The
 * bundle therefore runs on an opaque (`null`) origin - author inline JS executes,
 * but it cannot read the app origin's localStorage/cookies or call `/api/*` with
 * the viewer's credentials. The visibility check still runs on the app origin
 * (parent) for the HTML AND every asset request; gated bundles inline their assets
 * (fetched here, credentialed) so the opaque origin never makes a gated request,
 * while public bundles load assets back through this same route via an injected
 * `<base>`. Individual assets are still served with a strict `script-src 'none'`.
 *
 * Multi-page bundles: a bundle's other `.html` files (`/p/.../{slug}/guide/intro.html`)
 * are rendered exactly like the index - wrapper page, sandboxed srcdoc, same gate and
 * proof cookie - and never served as documents on the app origin. Every other asset is an
 * inert attachment, and `?download=1` forces that for a page too. Same-bundle links inside
 * the frame navigate at top level through the wrapper's hash bridge (see fragmentNav.ts),
 * so the proof cookie rides along and file downloads are not swallowed by the sandbox.
 *
 * Media and documents (see signedFiles.ts): after the gate, video/audio/PDF - and any file
 * a viewer navigates to or asks to download - are answered with a 302 to a short-lived
 * signed storage URL whose Content-Type is pinned from the extension, so the bytes come
 * from storage with Range support rather than through one buffered Lambda response. Gated
 * renders point their media elements at such URLs directly.
 *
 * Auth: baseApi({ auth: false }) so anonymous viewers can read public artifacts.
 * Two optional shims populate req.user for gated views: an Authorization: Bearer
 * JWT (optionalJwtAuth) and an X-API-Key (apiKeyAuth). A top-level browser
 * NAVIGATION carries neither, so for a gated bundle index with no credential we
 * return a small PUBLIC bootstrap shell (no secret) instead of 401; its inline
 * script reads the app's localStorage JWT and re-fetches this same route with
 * `?raw=1` + Authorization: Bearer, then injects the rendered srcdoc into the
 * sandboxed iframe client-side. The opaque-origin model is unchanged: the
 * bundle still runs in `sandbox={VIEWER_SANDBOX}` with NO allow-same-origin, the
 * token is read only by the trusted shell on the app origin (never the iframe),
 * and the visibility gate still runs for the HTML AND every asset. `?raw=1` is
 * served as inert text/plain so direct navigation can't execute it on the app origin.
 *
 * The loader shell covers bundles AND reply/fabfile. A gated reply/fabfile navigated with no
 * credential gets the same shell, which re-fetches `?raw=1` and injects the rendered page as the
 * iframe srcdoc; `renderViewerPage` carries a `script-src 'none'` CSP meta so it stays
 * script-free inside the shell's sandboxed iframe.
 *
 * Printing: the browser's own File > Print on this wrapper paginates only the iframe's visible
 * first screen, so "Save as PDF" prints the FRAME's live document instead - `VIEWER_SANDBOX`
 * carries `allow-modals` (without it `print()` is a silent no-op in a sandbox), every render
 * carries the in-frame trigger (`printBridge.ts`), and the wrapper button that asks for it
 * lives in the widget, the only script the Approach-B wrapper CSP admits.
 *
 * Outbound links: a framed render (shelled or not, public or gated) obeys the iframe sandbox,
 * and framing another origin stays refused by `frame-src`. So `VIEWER_SANDBOX` carries
 * `allow-popups`/`allow-popups-to-escape-sandbox` and `renderSandboxedBundle` retargets a
 * bundle's off-origin `<a href>`s to a new tab. Two things are still framed-only breakage:
 * author JS that assigns `location` off-origin, and a plain (no `target`) off-origin link in
 * a reply/fabfile body, which renders as markdown rather than through the bundle path.
 */

// Bearer-JWT first (browser/client loader), then X-API-Key (programmatic). apiKeyAuth
// early-returns when req.user is already set, so the order lets Bearer win.
const optionalJwtShim = optionalJwtAuth();
const optionalAuthShim = apiKeyAuth([ApiKeyScope.ARTIFACTS_PUBLISH, ApiKeyScope.ADMIN], undefined, {
  grandfatherLegacyKeys: true,
});

// Anonymous `/a/<shareToken>` requests are the abuse/DoS surface for share links.
// Bound them per client (keyed by IP for anonymous viewers); a bundle load fans out
// into one request per asset, so the limit is generous. Fixed bucket (not the path)
// so every token shares one counter per client rather than one counter per token.
const SHARE_RATE_LIMIT_WINDOW_MS = 60_000;
const SHARE_RATE_LIMIT_MAX = 600;
const shareRateLimitShim = rateLimit({
  limit: SHARE_RATE_LIMIT_MAX,
  windowMs: SHARE_RATE_LIMIT_WINDOW_MS,
  bucket: 'publish-share-token',
});

/** Run an Express-style middleware as a promise; resolves on next(), rejects on next(err). */
function runShim(
  shim: (req: Request, res: Response, next: NextFunction) => unknown,
  req: Request,
  res: Response
): Promise<void> {
  let resolved = false;
  return new Promise<void>((resolve, reject) => {
    const next: NextFunction = (err?: unknown) => {
      resolved = true;
      if (err) return reject(err instanceof Error ? err : new Error(String(err)));
      resolve();
    };
    Promise.resolve(shim(req, res, next))
      .then(() => {
        if (!resolved) resolve();
      })
      .catch(reject);
  });
}

/** CSP for bundle ASSETS - `script-src 'none'` so an HTML/SVG asset can never
 *  execute JS on the app origin (the index path is validated + script-stripped
 *  separately; assets are not validated, so they get the strictest policy). */
// App origin for CSP allowlists, derived from the account-tied PUBLISH_HOST (SERVER_DOMAIN,
// no brand fallback). Empty when unconfigured, in which case 'self'/data: still cover
// same-origin assets and the cross-origin app host is simply not allowlisted.
const APP_HOST_SRC = PUBLISH_HOST ? `https://${PUBLISH_HOST}` : '';
// Brand-driven fallback for shared-artifact titles; neutral when APP_NAME is unset.
const SHARED_FALLBACK_TITLE = process.env.APP_NAME ? `Shared from ${process.env.APP_NAME}` : 'Shared';
// Reply rows saved by an older title derivation still carry its markers or table/fence syntax, so
// re-derive those on read (see displayReplyTitle). Explicit reply titles and fabfile/bundle names are
// left verbatim. The basis is memoized per artifact object (one per request) so share meta, viewer and
// export parse the reply body at most once between them.
const titleBasisCache = new WeakMap<object, ReplyTitleBasis>();
const cachedReplyTitleBasis = (artifact: { renderedBody?: string }): ReplyTitleBasis => {
  let basis = titleBasisCache.get(artifact);
  if (!basis) {
    basis = replyTitleBasis(artifact.renderedBody ?? '');
    titleBasisCache.set(artifact, basis);
  }
  return basis;
};
const plainTitle = (title: string, artifact: { source: { kind: string }; renderedBody?: string }): string =>
  artifact.source.kind === 'reply'
    ? displayReplyTitleFromBasis(title, cachedReplyTitleBasis(artifact)) || SHARED_FALLBACK_TITLE
    : title;
/**
 * The publisher's own card image, else the deploy default. The stored URL is re-parsed so a
 * value that slipped past write-time validation (an older row, a direct DB edit) is dropped.
 */
function shareImageFor(artifact: PublishedArtifactLean): ShareImage | undefined {
  const own = artifact.shareImageUrl ? parseShareImageUrl(artifact.shareImageUrl) : null;
  if (!own) return defaultShareImage(process.env.APP_NAME);
  return { url: own, alt: plainTitle(artifact.title || SHARED_FALLBACK_TITLE, artifact) };
}
/** Link card for an ungated `/a/<token>` link; callers check the gate. */
function shareTokenMeta(
  artifact: PublishedArtifactLean,
  title = plainTitle(artifact.title || SHARED_FALLBACK_TITLE, artifact)
): ShareMetaOutput {
  return prepareShareTokenMeta({
    title,
    description: artifact.description,
    siteName: process.env.APP_NAME || '',
    image: shareImageFor(artifact),
  });
}
const withAppHost = (base: string) => (APP_HOST_SRC ? `${base} ${APP_HOST_SRC}` : base);
const ASSET_CSP = [
  "default-src 'none'",
  'sandbox',
  "script-src 'none'",
  withAppHost("style-src 'unsafe-inline'") + ' https://fonts.googleapis.com',
  withAppHost("img-src 'self' data:"),
  withAppHost("media-src 'self' data:"),
  withAppHost("font-src 'self'") + ' https://fonts.gstatic.com',
  "base-uri 'none'",
  "form-action 'none'",
  withAppHost("frame-ancestors 'self'"),
].join('; ');

// Images that miss a gated render's inline budget fall back to a signed storage URL. Without a
// browser signing origin that fallback is gone and they are dropped instead, which still beats
// losing the stylesheet.
const isSignableImage = (path: string) => !!inlineTypeFor(path)?.startsWith('image/');

// Share links are served same-origin, sandboxed, and must never be cached: no-store
// is what makes a token rotation/revoke take effect immediately (no stale CDN/browser copy).
const SHARE_CACHE_CONTROL = 'private, no-store, must-revalidate';
// In-document belt-and-suspenders for the X-Robots-Tag header, for UAs that honor the
// <meta> but not the header (and vice versa). Emitted on every page that is not opted
// into discovery (see `searchIndexable`).
const NOINDEX_META = '<meta name="robots" content="noindex,nofollow">';
// Referrer suppression, kept SEPARATE from NOINDEX_META and scoped to share links only.
// These two are independent decisions that must not ride along with each other:
//   - noindex applies to the default state of every public page.
//   - no-referrer exists to stop a /a/<shareToken> CAPABILITY leaking to third parties
//     via the Referer header on an outbound link the artifact author included.
// Applying no-referrer to all public pages would silently kill outbound referral
// attribution for every author, and would blank `document.referrer` inside the isolated
// bundle - which makes PIN_BRIDGE_JS fall back to `PO = '*'` and skip its inbound
// `e.origin` check. Pairing it with the noindex meta is what made that the DEFAULT
// configuration rather than a deliberate choice. Emitted alongside the matching
// Referrer-Policy header, so meta and header always agree.
const NO_REFERRER_META = '<meta name="referrer" content="no-referrer">';

/**
 * Where a former address leads: the official post that moved away from it, keeping the asset path and the query.
 * Null when the post is not being served, so the caller answers the same 404 as for an address never used.
 */
async function formerAddressTarget(
  requested: { tier: PublishScopeTier; scopeId: string; slug: string; assetPath: string | null },
  query: Request['query']
): Promise<string | null> {
  const post = await findPostByFormerAddress(requested);
  if (!post || post.deletedAt || !(await loadLivePublisher(post))) return null;

  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    // Added by the rewrite to this route, not part of the address the visitor opened.
    if (name === 'path') continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(name, String(item));
  }
  const asset = requested.assetPath ? `/${encodeBundlePath(requested.assetPath)}` : '';
  const search = params.size > 0 ? `?${params.toString()}` : '';
  return `${buildPublishUrlPath(post.tier, post.scopeId, post.slug)}${asset}${search}`;
}

const handler = baseApi({ auth: false }).get(async (req: Request, res: Response) => {
  // Cache keys may omit Host; denials must not be reused on another artifact's origin either.
  if (isUsercontentHost(req.headers.host) || req.query.__uc === '1') {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  // Optional-auth shims populate req.user from a Bearer JWT or X-API-Key; anonymous
  // passes through. An INVALID X-API-Key short-circuits with 401 inside apiKeyAuth.
  await runShim(optionalJwtShim, req, res);
  if (res.headersSent) return;
  await runShim(optionalAuthShim, req, res);
  if (res.headersSent) return;

  const rawPath = req.query.path;
  const segments: string[] = Array.isArray(rawPath) ? rawPath.map(p => String(p)) : rawPath ? [String(rawPath)] : [];

  const resolved = parsePublishPath(segments);
  if (!resolved) {
    return sendLinkNotFound(req, res);
  }

  // No-sign-in share link (`/a/<shareToken>`). Possession of the token IS the read
  // capability, so share links are served same-origin + sandboxed and the special
  // serve modes below - the loader shell, `?format=raw`, `?raw=1`, and the isolated
  // `/uc` origin - are ALL disabled: none of them should widen a token link's surface,
  // and the token must never leak into a `*.usercontent` Host.
  const isShare = resolved.kind === 'share';
  const shareToken = resolved.kind === 'share' ? resolved.shareToken : '';
  const shareAssetPath = resolved.kind === 'share' ? resolved.assetPath : null;
  // Bundle file sub-path, via `/p/...` or `/a/<token>/...`. A page (`.html`) renders through
  // the wrapper like the index unless the viewer asked to download it.
  const requestedAssetPath = resolved.kind === 'bundle' || resolved.kind === 'share' ? resolved.assetPath : null;
  const isSubPage = !!requestedAssetPath && isBundlePagePath(requestedAssetPath) && req.query.download !== '1';

  // Rate-limit share links before touching the DB (throttled requests never query).
  // The shim rejects (via next(err)) once the bucket is full; map that to a 429 with
  // the Retry-After it already set.
  if (isShare) {
    try {
      await runShim(shareRateLimitShim, req, res);
    } catch {
      const retryAfter = res.getHeader('Retry-After');
      return res.status(429).json({ error: 'Too many requests', retryAfter });
    }
    if (res.headersSent) return;
  }

  // `?raw=1` is the authenticated re-fetch issued by the client-side loader shell:
  // it returns just the inner srcdoc (not the iframe wrapper) so the shell can inject it.
  // The visibility gate is UNCHANGED for raw requests - an unauthorized raw request still
  // 401/403s and NEVER falls back to the shell (that would loop the loader). Honored for
  // share links too: the gate runs FIRST on every request (raw included), so a raw
  // re-fetch returns only content the caller is already authorized for and never widens
  // a token link's surface - this is what lets a DOMAIN-gated /a/<token> link recover via
  // the loader shell (the shell re-fetches ?raw=1 with the viewer's Bearer).
  const isRaw = req.query.raw === '1';
  // `?format=raw` is the PUBLIC plain-text alternate advertised via `<link rel="alternate">`
  // on the wrapper. Distinct from `?raw=1`: format=raw exposes a stable text/plain view of the
  // artifact for agents/unfurlers/answer engines; raw=1 is the loader shell's internal
  // authenticated re-fetch. Only ever honored for artifacts with visibility === 'public'.
  const isFormatRaw = !isShare && req.query.format === 'raw';
  // Approach B: set by the `/uc/*` rewrite - this request is for the bundle on
  // its per-artifact isolated origin ({publicId}.usercontent.app.<domain>), served AS the page.
  const isIsolated = !isShare && req.query.__uc === '1';
  if ((isUsercontentHost(req.headers.host) && !isIsolated) || (isIsolated && isFormatRaw)) {
    return res.status(404).json({ error: 'Not found' });
  }
  // `?export=md|html` (issue #1142) - hand the artifact's CONTENT back as a downloaded
  // file. Distinct from `?format=raw` (a public plain-text alternate for agents and
  // unfurlers): an export is an attachment, is offered on share links and gated pages the
  // viewer is already authorized for, and only in formats that convert faithfully for the
  // artifact's kind. An empty `?export=` falls through to the normal page render.
  const rawExport = typeof req.query.export === 'string' ? req.query.export : '';

  // Resolve the artifact.
  let artifact: PublishedArtifactLean | null = null;
  if (resolved.kind === 'share') {
    // Shared filter, not a hand-rolled one: findByShareToken cannot be used here (it needs a
    // lean read), but its index use and revocation semantics must not diverge from it.
    artifact = await PublishedArtifact.findOne({
      deletedAt: null,
      ...shareTokenFilter(resolved.shareToken),
    }).lean<PublishedArtifactLean>();
  } else if (resolved.kind === 'bundle') {
    artifact = await PublishedArtifact.findOne({
      tier: resolved.tier,
      scopeId: resolved.scopeId,
      slug: resolved.slug,
      deletedAt: null,
    }).lean<PublishedArtifactLean>();
  } else {
    artifact = await PublishedArtifact.findOne({
      publicId: resolved.publicId,
      'source.kind': resolved.kind,
      deletedAt: null,
    }).lean<PublishedArtifactLean>();
  }
  if (!artifact && resolved.kind === 'bundle' && !isIsolated) {
    const moved = await formerAddressTarget(resolved, req.query);
    if (moved) {
      // Permanent, but not cached: unpublishing the post must turn the old address into a 404 at once.
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(301, moved);
    }
  }
  if (!artifact) {
    // Unknown OR revoked token -> plain 404 (never 401/403), so a prober can't
    // distinguish a revoked/never-existed token from a private artifact.
    return sendLinkNotFound(req, res);
  }
  if (
    isIsolated &&
    (artifact.source.kind !== 'bundle' || publicIdFromUsercontentHost(req.headers.host) !== artifact.publicId)
  ) {
    return res.status(404).json({ error: 'Not found' });
  }
  // Nothing is served on behalf of a deleted, banned or suspended account, or of an organization that no
  // longer publishes officially - the same plain 404,
  // so the cases stay indistinguishable. Backstop for account removal paths that skip
  // purgeUserPublishedArtifacts; also supplies the "Shared by" name for the viewer page.
  const owner = await loadLivePublisher(artifact);
  if (!owner) {
    return sendLinkNotFound(req, res);
  }

  const storage = getPublishedArtifactsStorage();
  const signFile = makeBundleFileSigner(
    storage,
    artifact,
    resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto'])
  );

  // A `public` artifact with an access gate must NOT serve like open-public:
  // no CDN caching, no isolated public origin, and bundles inline their assets
  // (the opaque-origin iframe can't carry the proof cookie on subresource
  // fetches).
  // Share links have their own always-no-store policy and are handled by kind.
  const ownerOnly = artifact.ownerOnly === true;
  if (ownerOnly) res.setHeader('Cache-Control', cacheControlFor('private'));
  const isOpenPublic = !ownerOnly && artifact.visibility === 'public' && !artifact.accessGate;

  // Search-engine indexability is an explicit owner opt-in (`discoverable`), NOT a
  // side effect of being public. "Anyone with the link may view" and "listed in every
  // search engine" are different promises, and owners reliably read the first as the
  // second; defaulting to noindex means the surprising outcome requires a deliberate
  // choice. Everything not opted in - gated, private, share-token links, and public
  // artifacts whose owner never asked for it - is noindexed at BOTH layers (this
  // header and the in-document <meta>), since a UA may honor one and not the other.
  //
  // Set ONCE here, before any response branch below, so a new branch inherits the safe
  // default instead of having to remember the header. Only an opted-in open-public
  // artifact skips it.
  //
  // Deliberately NOT paired with a robots.txt Disallow. A crawler blocked from FETCHING
  // a page can still index the URL from a link it found elsewhere, and will never read
  // the noindex it was blocked from seeing. Allowing the crawl and serving noindex is
  // the combination that actually keeps a page out of the index; disallow-without-
  // noindex is the misconfiguration that has burned several LLM share features.
  // Opting in makes exactly ONE url indexable: the artifact's canonical `/p/...` page.
  // `isCanonicalDoc` below is that page and nothing else. Every other surface this route
  // can serve is a duplicate, a fragment, or a superseded copy of it, and each would
  // compete with the real page in results while lacking its wrapper, branding, and (for
  // the non-HTML ones) any way to carry a canonical link at all:
  //  - isShare:      a /a/<token> link can resolve to an artifact that is ALSO open-public
  //                  and opted in. Possession of the token is the grant; a search result
  //                  would hand that grant to everyone.
  //  - isIsolated:   the `{publicId}.usercontent...` origin serves the BARE bundle.
  //  - embed=1:      built to be framed inside someone else's page, not to stand alone.
  //  - ?v=<sha>:     a SUPERSEDED version. The version switcher emits real crawlable
  //                  <a> anchors, so a replaced v1 is reachable and would otherwise be
  //                  indexed alongside the v2 that replaced it. rel=canonical is a hint,
  //                  not a guarantee - this is the one that actually bites.
  //  - ?format=raw:  text/plain, so it can carry NEITHER a robots meta nor a canonical
  //                  tag - the header here is its only control. Advertised to crawlers
  //                  via rel="alternate" on the page that just became indexable.
  //  - ?raw=1:       the loader shell's internal srcdoc fetch, not a page.
  //  - ?a=<N>:       one embedded sub-artifact as a bare srcdoc document.
  //  - ?export=<f>:  an attachment copy of the page, not the page.
  //  - assetPath:    an individual bundle file. A bundle may ship .html assets, which
  //                  would otherwise be standalone indexable pages with no wrapper.
  // Read `embed` off the query directly: the `isEmbed` binding is computed further down,
  // after several response branches that must already carry the right header.
  const isCanonicalDoc =
    !isShare &&
    !isIsolated &&
    !isRaw &&
    !isFormatRaw &&
    req.query.embed !== '1' &&
    !req.query.v &&
    !req.query.a &&
    !rawExport &&
    !(resolved.kind === 'bundle' && resolved.assetPath);
  const searchIndexable = isCanonicalDoc && isOpenPublic && artifact.discoverable === true;
  if (!searchIndexable) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }

  // The isolated `/uc` origin is an OPEN-public-only surface (a distinct SOP
  // partition with no /api routes and an app-host-scoped proof cookie). If an
  // artifact was embedded open-public and later GAINED a gate, existing /uc
  // embeds/bookmarks must NOT try to serve the gate here - the passphrase shell
  // would render on *.usercontent where its POST 404s and the proof cookie is
  // scoped to the wrong host (infinite re-prompt). 404 instead, so the embed
  // fails cleanly and the viewer uses the canonical /p URL (which gates properly).
  if (isIsolated && !isOpenPublic) {
    return res.status(404).json({ error: 'Not found' });
  }
  const effectiveVisibility: PublishVisibility = isOpenPublic
    ? 'public'
    : ownerOnly || artifact.visibility === 'public'
      ? 'private'
      : artifact.visibility;

  // Access gate - runs on the HTML AND every asset request. Share links go through
  // checkShareGrant (token possession = read, even for a non-public artifact); every
  // other path uses the visibility-enum ladder. BOTH honor the artifact's accessGate:
  // the passphrase proof cookie is verified here (per-artifact, audience-scoped JWT)
  // and passed in as an established fact, never the raw cookie.
  const passphraseVerified =
    !ownerOnly && artifact.accessGate?.kind === 'passphrase' && requestHasGateProof(req, artifact.publicId);
  // Normalize accessGate to explicit null (a lean read of a pre-gate doc may omit
  // it) - VisibilityCheckArtifact now REQUIRES the field so a missing projection
  // can't silently bypass the gate.
  const gateArtifact = {
    ...artifact,
    ownerOnly,
    accessGate: ownerOnly ? null : (artifact.accessGate ?? null),
    organizationId: artifact.organizationId ?? null,
  };
  const access = isShare
    ? await checkShareGrant(gateArtifact, { user: req.user as PublishUser | undefined, passphraseVerified })
    : await checkVisibility(gateArtifact, req.user as PublishUser | undefined, { passphraseVerified });
  if (!access.ok) {
    // Passphrase-gated item navigated without a valid proof -> serve the PUBLIC
    // passphrase prompt shell (no artifact data) instead of a bare 401. Takes
    // precedence over the JWT loader shell below: a Bearer re-fetch can never
    // satisfy a passphrase gate, so the loader would dead-end at "sign in".
    // Applies to /p AND /a navigations; assets, ?raw=1 and ?format=raw hard-fail.
    const wantsPassphrasePrompt =
      access.reason === 'passphrase' && !isRaw && !isFormatRaw && (!requestedAssetPath || isSubPage);
    if (wantsPassphrasePrompt) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      // The passphrase prompt is the one page with a CREDENTIAL input, so it must
      // not be frame-able (clickjacking the passphrase field). frame-ancestors
      // 'self' + a tight static-page policy; form-action 'self' since the inline
      // script POSTs same-origin to /api/publish/gate/passphrase (PR #390 review).
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'self'; base-uri 'none'"
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // X-Robots-Tag already set above: a gated artifact is never searchIndexable.
      if (isShare) res.setHeader('Referrer-Policy', 'no-referrer');
      return res.status(200).send(renderPassphraseShell());
    }
    // Gated INDEX/page navigated with NO credential -> return the PUBLIC client-side loader
    // shell instead of a hard 401. Its inline script reads the localStorage JWT and re-fetches
    // `?raw=1` with Authorization: Bearer, then injects the result as the iframe srcdoc. The
    // discriminator is `!req.user` (no usable credential on this request): re-fetching only
    // helps when none was presented. A request that DID carry a credential and still failed
    // (403 - authed-but-unauthorized) re-fetches to no avail, so it falls through to the hard
    // status below. Applies to bundle indexes AND reply/fabfile pages: all are top-level
    // navigations that carry no Authorization header, so the same token-recovery works. The
    // reply/fabfile `?raw=1` render carries its own `script-src 'none'` meta (renderViewerPage),
    // so it stays script-free even inside the shell's allow-scripts iframe. NOT for: bundle
    // ASSETS (gated bundles inline their assets, so the opaque iframe never requests them),
    // `?raw=1` (the loader's own fetch - a shell there would loop), or `?format=raw` (a
    // plain-text API surface - an HTML shell would violate the caller's Accept expectation,
    // and format=raw is public-only anyway, so it falls through to the hard status).
    // Share links reach here only for a DOMAIN gate with no credential (Tier-1 open
    // links grant unconditionally; passphrase share links took the prompt branch
    // above). The loader shell's localStorage-JWT re-fetch is exactly the recovery a
    // domain gate needs, so share navigations (not share asset sub-paths) get it too.
    // `?export=` is excluded for the same reason as `?raw=1`: the shell recovers a
    // NAVIGATION by re-fetching `?raw=1`, which yields the page, not the export - so an
    // export request would dead-end on an HTML shell delivered as a download. Hard-fail
    // instead. (The passphrase prompt above is different: it reloads the SAME url on
    // success, so a gated export URL genuinely unlocks through it.)
    // A sub-page is a navigation like the index, so it recovers through the same shell.
    const wantsLoaderShell = !isRaw && !isFormatRaw && !rawExport && !req.user && (!requestedAssetPath || isSubPage);
    if (wantsLoaderShell) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', buildWrapperCsp(req, '', [], await signFile.origin()));
      res.setHeader('Connection-Allowlist', ANY_URL_CONNECTION_ALLOWLIST);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // Static shell - intentionally carries no artifact data (title/id), so an anonymous
      // viewer of a gated bundle learns nothing; the real title appears only once the
      // authenticated ?raw=1 srcdoc renders.
      return res.status(200).send(renderBundleLoaderShell(await signFile.origin()));
    }
    return res.status(access.status).json({ error: access.error });
  }

  // #408: audit an authenticated view of a DOMAIN-gated artifact. Access is granted
  // here, so bumpViewCount below records both the aggregate count and (for domain
  // gates) the per-account audit row. Computed once so whichever view-serving branch
  // runs records it exactly once (assets of gated bundles are inlined, so no
  // sub-request double-counts). Fire-and-forget inside bumpViewCount.
  const gateViewAudit =
    gateArtifact.accessGate?.kind === 'domain'
      ? { gateKind: 'domain' as const, sourceIp: getClientIp(req), viewerEmailDomain: access.viewerEmailDomain }
      : undefined;

  // Per-link view counting (#3255 step 2). Computed once here and threaded to every
  // bumpViewCount call the way gateViewAudit is, so no branch recomputes it. Undefined for a
  // row the backfill has not reached yet (it resolved through the legacy scalar): such a view
  // still serves and still bumps the artifact counters, just without a per-link count.
  const shareTokenEntryId = isShare
    ? liveShareTokens(artifact).find(entry => entry.token === shareToken)?._id
    : undefined;

  if (isShare) {
    // No-sign-in links are unlisted capabilities: stop the token leaking to third
    // parties via the Referer header on any outbound link the artifact author
    // included. Set once here so every share response below (viewer page, asset,
    // wrapper) inherits it. The matching X-Robots-Tag is already set above - a share
    // link resolves through the token, never through `discoverable`, so it can never
    // be searchIndexable.
    res.setHeader('Referrer-Policy', 'no-referrer');
  }

  // Resolve `?export=` only AFTER the gate above, so an export can never be reachable
  // on a path the viewer page itself isn't - it hands back the whole content, so it must
  // sit behind exactly the same visibility/share/passphrase check. Reject anything we
  // cannot answer honestly: an unknown format, a format with no faithful conversion for
  // this kind (see exportFormatsFor), or the isolated origin, which serves the bare
  // bundle and carries none of the app's affordances.
  const exportFormat: PublishExportFormat | null = rawExport ? parseExportFormat(rawExport) : null;
  if (rawExport && (!exportFormat || !supportsExport(artifact.source.kind, exportFormat) || isIsolated)) {
    return res.status(404).json({ error: 'Not found' });
  }
  // Exports are always no-store, even for an open-public artifact - the same reasoning that
  // made `?v=` a no-store cold path: if the shared cache does not key on the query string, a
  // cached `?export=` response would be an ATTACHMENT served in place of the page. A
  // user-initiated download is not a hot path, so there is nothing to trade away.
  const exportCacheControl = 'private, no-store, must-revalidate';

  const viewerIsProspect = shouldShowSignupGate(effectiveVisibility, req.user as { id?: string });
  // Exports and the plain-text alternate are never rendered pages, so they never carry it.
  // A share-link holder is already authorized to see everything on this page, so there is
  // nothing to invite them past. Stored bundle bytes may have the gate baked in at publish
  // time; it is stripped below whenever this is false, which also covers a visibility
  // change after publish.
  const showSignupGate = viewerIsProspect && !isShare && !exportFormat && !isFormatRaw;
  // An authenticated view of an open-public page drops the gate, so it must not land in the
  // shared cache and be handed to anonymous viewers.
  const viewCacheControl = isShare
    ? SHARE_CACHE_CONTROL
    : isOpenPublic && !viewerIsProspect
      ? 'private, no-store'
      : cacheControlFor(effectiveVisibility);

  // Whether a plain, credential-free navigation to this artifact re-authorizes - the
  // condition for OFFERING an export link on a viewer surface. A `?export=` click is a
  // fresh top-level request with no Authorization header, so anything that needs a Bearer
  // would answer it with a 401 instead of a file; those owners export from the Published
  // tab, which does send one. Cookies DO ride along, so a verified passphrase counts, and
  // an open share token counts because possession IS the grant. A share link with a DOMAIN
  // gate does NOT: that gate reads `req.user`, which a navigation cannot supply.
  // Deliberately stricter than `canFrameArtifacts` below, which treats every share link as
  // self-authorizing and has the same domain-gate gap for its `?a=` frames.
  const exportSelfAuthorizes = isOpenPublic || passphraseVerified || (isShare && !ownerOnly && !artifact.accessGate);

  // -- Reply / fabfile: render the snapshot body to a sanitized viewer page. --
  if (artifact.source.kind === 'reply' || artifact.source.kind === 'fabfile') {
    if (exportFormat) {
      // Markdown is offered for replies only - `renderedBody` is the assistant's own
      // markdown there, so the export is the source text, not a conversion of it. The
      // HTML export is the viewer page rendered standalone (embedded artifacts inlined,
      // app-origin chrome dropped) so the saved file stands on its own offline.
      const body =
        exportFormat === 'md'
          ? buildMarkdownExport(
              plainTitle(artifact.title || SHARED_FALLBACK_TITLE, artifact),
              artifact.description,
              replyBodyForExport(artifact)
            )
          : renderViewerPage(artifact, { noindex: true, noReferrer: isShare, standalone: true });
      bumpViewCount(artifact, req.user as { id?: string } | undefined, req.headers['user-agent'], {
        gateView: gateViewAudit,
        shareTokenEntryId,
      });
      return sendExport(
        res,
        exportFormat,
        plainTitle(artifact.title || SHARED_FALLBACK_TITLE, artifact),
        body,
        exportCacheControl
      );
    }
    // Reply/fabfile artifact sub-document (`?a={index}`): serve one embedded HTML/SVG artifact as a
    // standalone SANDBOXED document for the viewer page's iframe. Author JS runs, but the
    // response's `sandbox allow-scripts` CSP forces an opaque origin (NO allow-same-origin)
    // even on a direct top-level navigation, so it can never read the app origin's token -
    // the same isolation the bundle path relies on. The viewer only emits `?a` for html/svg
    // artifacts, so an out-of-range or non-embeddable index is a 404. The visibility gate already
    // ran above, so this reads only content the caller is authorized for. Require a non-empty `a`
    // so `?a=` doesn't coerce to index 0 (Number('') === 0); an empty value falls through to the
    // normal page render instead.
    if (typeof req.query.a === 'string' && req.query.a !== '') {
      const idx = Number(req.query.a);
      const { artifacts } = extractViewerArtifacts(replyBodyForExport(artifact), artifact.source.kind);
      const target = Number.isInteger(idx) && idx >= 0 ? artifacts[idx] : undefined;
      if (!target || (target.type !== 'html' && target.type !== 'svg')) {
        return res.status(404).json({ error: 'Not found' });
      }
      const docOrigin = resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto']);
      const { srcdoc } = renderSandboxedBundle({
        indexHtml: target.content,
        urlBase: '',
        origin: docOrigin,
        visibility: effectiveVisibility,
        // Self-contained artifact (no manifest assets): inline mode with an empty asset
        // map only absolutizes blessed-lib scripts and drops any stray relative refs.
        assetMode: 'inline',
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', buildReplyArtifactCsp(req));
      res.setHeader('Connection-Allowlist', ANY_URL_CONNECTION_ALLOWLIST);
      res.setHeader('Cache-Control', isShare ? SHARE_CACHE_CONTROL : cacheControlFor(effectiveVisibility));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // No bumpViewCount here: this sub-document is a sub-resource of the reply page (the iframe),
      // which already counted the view; counting again would double every framed-artifact view.
      return res.status(200).send(srcdoc);
    }
    if (isFormatRaw) {
      if (!isOpenPublic) {
        return res.status(404).json({ error: 'Not found' });
      }
      return sendRawArtifact(
        res,
        artifact,
        replyBodyForExport(artifact),
        req.user as { id?: string } | undefined,
        req.headers['user-agent']
      );
    }
    // Base URL this page was reached at, so the embedded-artifact iframes point back to the
    // same route (`/p/r|f/{publicId}` or the `/a/{token}` share) carrying the same authorization.
    // Both the reply and fabfile branches of renderViewerPage consume selfPath + canFrameArtifacts
    // to frame embedded html/svg artifacts (fabfile keeps its non-artifact text as escaped <pre>).
    const sourcePrefix = artifact.source.kind === 'reply' ? 'r' : 'f';
    const selfPath = isShare ? `/a/${encodeURIComponent(shareToken)}` : `/p/${sourcePrefix}/${artifact.publicId}`;
    // Whether an embedded artifact can be framed via its `?a=` sub-document. The artifact iframe
    // is a fresh same-origin request that carries only what the browser attaches automatically:
    // an open-public page has no gate, a `/a/{token}` share re-authorizes by the token IN the
    // path, and a passphrase gate re-verifies from the same-origin proof COOKIE. A Bearer-gated
    // reply (org/domain visibility) authorizes off `req.user` from the Authorization header, which
    // an iframe navigation cannot send - so it would dead-end at a nested loader shell. For those
    // we render the placeholder card instead of a frame that can never load.
    const canFrameArtifacts = isOpenPublic || (isShare && !ownerOnly) || passphraseVerified;
    const exportFormats = exportSelfAuthorizes ? exportFormatsFor(artifact.source.kind) : [];
    // Same open-public / ungated-share split as the bundle wrapper's shareMeta: a token link
    // to an open-public artifact still gets only the token card. The page is already
    // server-rendered text, so it needs no noscript excerpt.
    const docOrigin = resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto']);
    const canonicalUrl = `${docOrigin}/p/${sourcePrefix}/${artifact.publicId}`;
    const buildShareMeta: ViewerShareMetaBuilder | null =
      !isShare && isOpenPublic
        ? view =>
            prepareShareMeta({
              title: view.title,
              description:
                artifact.description?.trim() ||
                (artifact.source.kind === 'fabfile' ? view.excerpt.replace(/\s+/g, ' ').trim() : undefined),
              bodyForExcerpt: artifact.source.kind === 'reply' ? view.excerpt : undefined,
              canonicalUrl,
              rawUrl: `${canonicalUrl}?format=raw`,
              siteName: process.env.APP_NAME || '',
              image: shareImageFor(artifact),
            })
        : isShare && !artifact.accessGate
          ? view => shareTokenMeta(artifact, view.title)
          : null;
    const byline = isIsolated ? null : await loadOfficialByline(artifact);
    const logoOrigin = officialLogoOrigin(byline);
    const page = renderViewerPage(artifact, {
      noindex: !searchIndexable,
      noReferrer: isShare,
      selfPath,
      canFrameArtifacts,
      exportFormats,
      sharedBy: pickSharedByName(owner),
      byline,
      signupGate: showSignupGate,
      starterCredits: showSignupGate ? await getOpenSignupStarterCredits() : 0,
      signupReturnTo: selfPath,
      buildShareMeta,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // The page itself stays script-free (`script-src 'none'` neutralizes any markup that
    // slipped past the sanitizer); embedded artifacts run only inside their own sandboxed
    // `?a=` iframe, permitted via `frame-src`/`child-src 'self'` (child-src for older UAs).
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "script-src 'none'",
        "style-src 'unsafe-inline'",
        `${withAppHost("img-src 'self' data:")}${logoOrigin ? ` ${logoOrigin}` : ''}`,
        "font-src 'self' https://fonts.gstatic.com",
        "frame-src 'self'",
        "child-src 'self'",
        "base-uri 'self'",
        "form-action 'none'",
        "frame-ancestors 'self'",
      ].join('; ')
    );
    res.setHeader('Cache-Control', viewCacheControl);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    bumpViewCount(artifact, req.user as { id?: string } | undefined, req.headers['user-agent'], {
      gateView: gateViewAudit,
      shareTokenEntryId,
    });
    return res.status(200).send(page);
  }

  // ?format=raw is a public-only surface; reject before touching storage on gated bundles
  // so a private artifact can never be pulled from S3 by a raw request (defense in depth on
  // top of the format=raw text-extraction gate later).
  if (isFormatRaw && !isOpenPublic) {
    return res.status(404).json({ error: 'Not found' });
  }

  // -- Bundle: serve HTML (asset rewrite + inline-script strip) or stream an asset. --

  // Asset sub-path for a bundle, whether reached via `/p/...` or a `/a/<token>/...`
  // share link. Share bundles use the <base> asset model, so their assets re-enter
  // HERE carrying the token and are authorized by the same checkShareGrant above.
  const assetPath = resolved.kind === 'bundle' ? resolved.assetPath : shareAssetPath;
  if (assetPath && !isSubPage) {
    const fileEntry = artifact.manifest.find(f => f.path === assetPath);
    if (!fileEntry) {
      return res.status(404).json({ error: 'Asset not in artifact manifest' });
    }
    const wantsDownload = req.query.download === '1';
    // One URL answers with a redirect or with bytes depending on how it was requested.
    res.setHeader('Vary', 'Sec-Fetch-Dest, Sec-Fetch-Mode');
    // `?sign=1`: the loader shell's Bearer-authorized request for a signed link it can open
    // at top level (a plain navigation there carries no credential). Gate already passed.
    if (req.query.sign === '1') {
      const url = await signFile(assetPath, wantsDownload, SIGNED_LINK_TTL_SECONDS);
      res.setHeader('Cache-Control', 'private, no-store');
      return url ? res.status(200).json({ url }) : res.status(404).json({ error: 'Not found' });
    }
    // Storage serves a file (Range, any size, byte-exact) when it is a download, too large to
    // buffer, or loaded by a media element, a frame or a top-level navigation. Everything else
    // keeps the buffered same-origin path below: subresources such as CSS, and script loads
    // (`fetch`/XHR, a `crossorigin` media element), which arrive with an empty or missing
    // Sec-Fetch-Dest or in CORS mode. A redirect would break those, because the isolated
    // origin's CSP has `connect-src 'self'` and the bucket's CORS does not list it.
    if (
      wantsDownload ||
      (fileEntry.size ?? 0) > BUFFERED_FILE_MAX_BYTES ||
      (isRedirectedFetchDest(req.headers['sec-fetch-dest']) && req.headers['sec-fetch-mode'] !== 'cors')
    ) {
      const url = await signFile(assetPath, wantsDownload, SIGNED_LINK_TTL_SECONDS);
      if (url) {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Location', url);
        return res.status(302).end();
      }
    }
    try {
      const buf = await (assetPath === 'index.html'
        ? downloadPublishedIndex(artifact, storage)
        : storage.download(`${artifact.storageKeyPrefix}${assetPath}`));
      // The edge adapter text-converts any body whose type it does not list as binary.
      res.setHeader('Content-Type', bufferedContentType(fileEntry.mimeType));
      // Publishers control MIME metadata; every asset navigation must download, even with an unknown type.
      res.setHeader('Content-Disposition', 'attachment');
      res.setHeader('Content-Length', String(buf.length));
      // `?download=1` on a page is never cached: a cache that ignores the query string would
      // otherwise hand this attachment out in place of the page (same reasoning as `?export=`).
      const forcedDownload = req.query.download === '1' && isBundlePagePath(assetPath);
      res.setHeader(
        'Cache-Control',
        isShare || isIsolated || forcedDownload ? SHARE_CACHE_CONTROL : cacheControlFor(effectiveVisibility)
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // SECURITY: assets are served same-origin and validateBundle only vets
      // index.html - so an attacker could ship a second `evil.html` or `evil.svg`
      // with inline scripts. Enforce `script-src 'none'` on EVERY asset so HTML/SVG
      // assets can never execute JS on the app origin (css/img/fonts unaffected).
      res.setHeader('Content-Security-Policy', ASSET_CSP);
      return res.status(200).send(buf);
    } catch {
      return res.status(404).json({ error: 'Asset not found' });
    }
  }

  // Version selection (?v={sha}): serve a historical index from the archive when
  // the requested sha is a KNOWN version and not the current one. The sha must be
  // in the artifact's version list (prevents arbitrary archive reads). Only
  // index.html is versioned - assets resolve against the current manifest.
  // "Current" sha = the index anchor, or the latest history entry if the anchor is
  // missing (defensive - older rows may lack sha256Index). Comparing against this
  // prevents misclassifying ?v=<latest> as older and reading a non-existent
  // versions/<latest>.html (latest bytes live at index.html).
  //
  // A sub-page is the bundle file being rendered in place of index.html. Only the index is
  // versioned, so `?v` is ignored for it, like for every other asset.
  const pagePath = isSubPage && assetPath ? assetPath : 'index.html';
  if (isSubPage && !artifact.manifest.some(f => f.path === pagePath)) {
    return res.status(404).json({ error: 'Asset not in artifact manifest' });
  }
  const versionsList = artifact.versions ?? [];
  const currentSha = artifact.sha256Index ?? versionsList[versionsList.length - 1]?.sha256Index;
  const requestedVersion = !isSubPage && typeof req.query.v === 'string' ? req.query.v : '';
  const isKnownOlderVersion =
    !!requestedVersion && requestedVersion !== currentSha && versionsList.some(v => v.sha256Index === requestedVersion);
  const indexKey = isKnownOlderVersion
    ? `${artifact.storageKeyPrefix}versions/${requestedVersion}.html`
    : pagePath === 'index.html'
      ? currentPublishedIndexKey(artifact)
      : `${artifact.storageKeyPrefix}${pagePath}`;

  let indexHtml: string;
  try {
    indexHtml = (
      await (pagePath === 'index.html' && !isKnownOlderVersion
        ? downloadPublishedIndex(artifact, storage)
        : storage.download(indexKey))
    ).toString('utf-8');
  } catch {
    return res.status(isKnownOlderVersion ? 404 : 500).json({
      error: isKnownOlderVersion ? 'Version not found' : 'Artifact index.html missing from storage',
    });
  }
  // The gate is then the page's one sign-up CTA, so the brand cards that would compete with it
  // (the footer card baked just above it, the wrapper bar's "Try" link) are hidden - not
  // removed, so the gate bridge and widget can restore them for a signed-in viewer.
  const signupGateShown = showSignupGate && hasSignupGateHtml(indexHtml);
  indexHtml = signupGateShown
    ? holdShareFooterCtaBeforeGate(
        replaceSignupGateHtml(indexHtml, {
          starterCredits: await getOpenSignupStarterCredits(),
          // A bundle can be served from the isolated usercontent origin, so /register is anchored to
          // the app explicitly; the gate is only shown at the canonical /p path.
          appOrigin: process.env.APP_URL,
          returnTo: buildPublishUrlPath(artifact.tier, artifact.scopeId, artifact.slug),
        })
      )
    : stripSignupGateHtml(indexHtml);

  if (isFormatRaw) {
    if (!isOpenPublic) {
      return res.status(404).json({ error: 'Not found' });
    }
    return sendRawArtifact(
      res,
      artifact,
      stripToText(indexHtml, 50000),
      req.user as { id?: string } | undefined,
      req.headers['user-agent']
    );
  }

  // Approach B: on the per-artifact isolated origin the bundle is served at a
  // DISTINCT path (`/uc/...`) so the CDN can't collide the app-origin wrapper with the
  // isolated bundle even on a cache policy that doesn't key on Host. Assets resolve
  // against this same base, so they stay on the isolated origin too.
  const canonicalPath = buildPublishUrlPath(artifact.tier, artifact.scopeId, artifact.slug); // /p/{prefix}/{scope}/{slug}
  const isolatedPath = canonicalPath.replace(/^\/p\b/, '/uc');
  // Share bundles resolve their <base>-relative assets back through `/a/<token>/...`
  // (self-authorized by the token); /p uses the canonical path (or isolated /uc path).
  const shareBase = isShare ? `/a/${encodeURIComponent(shareToken)}` : '';
  const urlBase = isShare ? shareBase : isIsolated ? isolatedPath : canonicalPath;

  // Document origin the sandboxed bundle resolves absolute URLs against (blessed libs, the
  // public-tier <base>). resolveDocOrigin treats Host / X-Forwarded-Proto as untrusted: it
  // format-validates AND allowlists the host, so a crafted `Host: attacker.com`
  // can't mint a CSP whitelisting attacker.com - it falls back to the app host.
  const docOrigin = resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto']);

  // Bundle export (`?export=html` - the only faithful format for a bundle; the guard above
  // already rejected `md`). Assets are inlined REGARDLESS of visibility, unlike the served
  // view: a downloaded file has no route to fetch them back through, so the export is only
  // faithful if it is self-contained. Blessed-library <script> refs still absolutize to the
  // app host, so a saved bundle that used one needs network to render fully.
  if (exportFormat) {
    const collected = await collectInlineAssets({
      // Pages are separate documents, never inlined. A download has no route to fetch a signed
      // link through either, so media is inlined like any other file while it fits the budget.
      manifest: artifact.manifest.filter(f => !isBundlePagePath(f.path)),
      load: path => storage.download(`${artifact.storageKeyPrefix}${path}`),
    });
    const skipped = [...collected.oversized, ...collected.failed];
    if (skipped.length) {
      // No silent truncation - the download is missing bytes, so say which.
      req.logger.warn('Publish export dropped assets', { publicId: artifact.publicId, skippedCount: skipped.length });
      res.setHeader('X-Publish-Dropped-Assets', String(skipped.length));
      res.setHeader('X-Publish-Dropped-Asset-Names', truncateHeaderList(skipped, 1024));
    }
    const { srcdoc: exportHtml } = renderSandboxedBundle({
      indexHtml,
      urlBase: '',
      origin: docOrigin,
      visibility: effectiveVisibility,
      assetMode: 'inline',
      assets: collected.assets,
      pagePath,
    });
    bumpViewCount(artifact, req.user as { id?: string } | undefined, req.headers['user-agent'], {
      gateView: gateViewAudit,
      shareTokenEntryId,
    });
    return sendExport(res, exportFormat, artifact.title, exportHtml, exportCacheControl);
  }

  // Gated (non-public) bundles: the opaque-origin iframe can't fetch assets through the
  // gated route (uncredentialed -> 401/403), so pre-fetch them HERE (post-gate, credentialed)
  // and inline them. Public bundles load assets back through this route via an injected <base>.
  // Share links use the <base> asset model (assets self-authorize via the token), so
  // they never inline - only gated `/p` bundles pre-fetch + inline their assets here.
  let inlineAssets: Map<string, SandboxAsset> | undefined;
  let signedAssets: Map<string, string> | undefined;
  let droppedAssets: string[] = [];
  if (ownerOnly || (isShare ? !!artifact.accessGate : !isOpenPublic)) {
    // The opaque frame's own requests carry no cookie, so media is pointed straight at
    // signed storage URLs minted here, after the gate.
    const signed = new Map<string, string>();
    // Baked into the page, so these must outlive it - but never the proof behind the render.
    const mediaTtl = mediaLinkTtlSeconds(passphraseVerified ? gateProofSecondsLeft(req, artifact.publicId) : null);
    for (const path of artifact.manifest.map(f => f.path).filter(isStreamedFile)) {
      const url = await signFile(path, false, mediaTtl);
      if (url) signed.set(path, url);
    }
    const collected = await collectInlineAssets({
      // Pages are navigated to, never inlined, and signed media needs no bytes, so neither
      // spends the inline budget. Media that got no link (no browser signing origin) is
      // inlined as on the buffered path, while it fits.
      manifest: artifact.manifest.filter(f => !isBundlePagePath(f.path) && !signed.has(f.path)),
      load: path => storage.download(`${artifact.storageKeyPrefix}${path}`),
      // index.html ships inside a double-quoted srcdoc attribute: `&` and `"` grow (see renderBundleWrapper)
      reservedBytes: Buffer.byteLength(indexHtml.replace(/&/g, '&amp;').replace(/"/g, '&quot;')),
      hasFallback: isSignableImage,
    });
    inlineAssets = collected.assets;
    for (const path of collected.oversized.filter(isSignableImage)) {
      const url = await signFile(path, false, mediaTtl);
      if (url) signed.set(path, url);
    }
    signedAssets = signed;
    droppedAssets = [...collected.oversized.filter(path => !signed.has(path)), ...collected.failed];
  }

  const { srcdoc: baseSrcdoc } = renderSandboxedBundle({
    indexHtml,
    urlBase,
    origin: docOrigin,
    scriptOrigin: isIsolated && PUBLISH_HOST ? `https://${PUBLISH_HOST}` : undefined,
    visibility: effectiveVisibility,
    assetMode: isShare ? (ownerOnly || artifact.accessGate ? 'inline' : 'base') : undefined,
    assets: inlineAssets,
    signedAssets,
    pagePath,
    // Same-page fragment links must scroll in place, not re-navigate the sandboxed
    // iframe (an opaque-origin navigation drops the SameSite proof cookie and
    // dead-ends a gated bundle at its prompt shell). Both the canonical /p path and
    // the path this render is reached at (share token / isolated alias) count.
    // A sub-page answers to its own path; `/index.html` is also the bundle root itself.
    pagePaths: isSubPage
      ? [
          `${urlBase}/${encodeBundlePath(pagePath)}`,
          `${canonicalPath}/${encodeBundlePath(pagePath)}`,
          ...(pagePath === 'index.html' ? [urlBase, canonicalPath] : []),
        ]
      : [urlBase, canonicalPath],
    // The isolated origin has no parent bridge; its frame navigates its own origin natively.
    routeBundleLinks: !isIsolated,
  });

  // Comment-pin bridge: when comments are enabled, inject a tiny trusted script INTO the
  // sandboxed bundle so pin-drop works over the iframe. Clicks over the iframe are consumed
  // by its own document, never reaching the parent overlay - so the bridge captures the
  // pin-drop click inside the iframe and postMessages the coords up to the wrapper widget,
  // and renders existing pin markers inside the bundle doc (scroll-correct). It exchanges
  // only non-sensitive UI data with the parent; it cannot read the app token (opaque origin).
  // Pins are anchored to the index document, so a sub-page carries neither pins nor overlay.
  const commentsEnabled = !isSubPage && !!artifact.commentPolicy && artifact.commentPolicy !== 'none';
  const pinnedSrcdoc = commentsEnabled ? injectPinBridge(baseSrcdoc) : baseSrcdoc;
  // A signed-in viewer is served this same gated render (no Bearer on a navigation, and the
  // page is shared-cached), so the wrapper widget asks the frame to drop the gate for them.
  const srcdoc = signupGateShown ? injectSignupGateBridge(pinnedSrcdoc) : pinnedSrcdoc;

  if (droppedAssets.length) {
    // No silent truncation - surface skipped assets to operators and reviewers, both the
    // count and the names (truncated to keep the header well under typical 8KB limits).
    req.logger.warn('Publish bundle dropped assets', {
      publicId: artifact.publicId,
      droppedCount: droppedAssets.length,
    });
    res.setHeader('X-Publish-Dropped-Assets', String(droppedAssets.length));
    res.setHeader('X-Publish-Dropped-Asset-Names', truncateHeaderList(droppedAssets, 1024));
  }

  // Raw mode: return ONLY the inner srcdoc for the loader shell to inject. Served as
  // inert text/plain + nosniff so a DIRECT navigation to `?raw=1` renders source text and
  // cannot execute on the app origin; `sandbox` in the CSP forces an opaque origin with no
  // script execution were a UA to ignore nosniff. fetch().text() is unaffected by either.
  if (isRaw) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    bumpViewCount(artifact, req.user as { id?: string } | undefined, req.headers['user-agent'], {
      gateView: gateViewAudit,
      shareTokenEntryId,
    });
    return res.status(200).send(srcdoc);
  }

  // `?v={sha}` historical views are a cold path served `no-store` (removes the
  // dependency on whether the CDN keys on the `v` query string).
  const bundleCacheControl = !isShare && isKnownOlderVersion ? 'private, no-store' : viewCacheControl;

  // The per-artifact isolated origin (Approach B), e.g. `abc123.usercontent.app.<domain>`.
  // Empty when SERVER_DOMAIN is unset (Approach B disabled) OR the artifact is non-public:
  // GATED bundles keep the same-origin sandboxed-srcdoc model (Approach A) because a
  // cross-origin iframe can't carry the viewer's app credentials to load a gated bundle
  // (and the app-origin handler is where the gated assets get inlined post-auth).
  // Share links stay on the same-origin sandboxed-srcdoc model (Approach A): never the
  // per-artifact isolated origin, so the token can't leak into a `*.usercontent` Host.
  const artifactHost = !isShare && isOpenPublic ? usercontentHostFor(artifact.publicId) : '';
  // Embed allowlist applies ONLY to an open-public artifact (a gated page is
  // no-store and never framed). Appended to frame-ancestors on both the wrapper
  // and, for the ancestor chain, the isolated bundle.
  const embedGrants = isOpenPublic ? (artifact.embedOrigins ?? []) : [];
  // Chrome-less render for an allowlisted embed (`?embed=1`): drop the version bar
  // and comment overlay so the widget is just the content (the canonical link back
  // to the real page still ships via shareMeta). Open-public, non-share only - the
  // query flag can't relax any gate.
  const isEmbed = !isShare && isOpenPublic && req.query.embed === '1';

  // -- Approach B: serve the bundle AS the page on its isolated origin. --
  // Reached via the `/uc/*` rewrite on `{publicId}.usercontent.app.<domain>`. The bundle runs
  // as a TRUE separate origin (its own SOP partition) - author inline JS executes, but it
  // cannot read the APP origin's localStorage/token (different origin). We validate the
  // host's publicId matches this artifact so one artifact's subdomain can't serve another's.
  if (isIsolated) {
    if (!artifactHost || publicIdFromUsercontentHost(req.headers.host) !== artifact.publicId) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', buildIsolatedBundleCsp(req, embedGrants, await signFile.origin()));
    res.setHeader('Connection-Allowlist', ANY_URL_CONNECTION_ALLOWLIST);
    // The CDN cache need not key on Host; never reuse one artifact's origin response on another.
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // No bumpViewCount here: the isolated bundle is loaded as a sub-resource of the
    // app-origin wrapper, which already counts the view. Counting here too would
    // double every view; a rare direct hit on the /uc URL goes uncounted (acceptable
    // undercount vs systematic 2x). View count is best-effort/non-authoritative anyway.
    return res.status(200).send(srcdoc);
  }

  // -- App origin: the trusted WRAPPER page (comment overlay reads the token here). --
  // Approach B -> embed the bundle via a CROSS-ORIGIN `<iframe src={isolatedSrc}>` (the
  // isolated origin provides the isolation; `allow-same-origin` there is safe because it
  // resolves to the usercontent origin, NOT the app origin -> no ATO). Gated on
  // isAppWrapperHost: only stages that PROVISION the `*.usercontent` alias serve the app at
  // `app.<domain>`, so if this wrapper is served from any other host (e.g. shared-dev's
  // `files.dev.<domain>`, which has no usercontent alias) we fall back to the same-origin
  // `sandbox="allow-scripts"` srcdoc model rather than point an iframe at an unprovisioned
  // (403-ing) host. SERVER_DOMAIN unset (local/dev/forks) -> artifactHost empty -> same fallback.
  const useIsolatedEmbed = !!artifactHost && isAppWrapperHost(req.headers.host);
  const isolatedSrc = useIsolatedEmbed
    ? `https://${artifactHost}${isolatedPath}${isSubPage ? `/${encodeBundlePath(pagePath)}` : ''}${
        requestedVersion ? `?v=${encodeURIComponent(requestedVersion)}` : ''
      }`
    : '';
  // OPEN-public shares emit full server-rendered meta + a noscript body + a link to
  // the raw plain-text variant so unfurlers, LLM URL fetchers, and non-JS crawlers see
  // more than the JS shell. Passphrase- and domain-gated pages deliberately get no meta -
  // the pre-auth shells carry no artifact data, and even post-auth renders skip the SEO
  // surface so a gate regression can never leak meta to crawlers. An ungated share-token
  // link gets only the author-chosen card (no body text, no canonical or og:url).
  //
  // Intentionally keyed on isOpenPublic and NOT on `discoverable`: unfurling and search
  // indexing are different things. Pasting a link into Slack should still produce a
  // title card for a non-discoverable artifact - unfurlers read OG tags and ignore
  // robots directives, while search crawlers honor the noindex above. Owners who opt
  // out of discovery are opting out of the index, not out of link previews.
  // A sub-page is not the canonical document, so it carries none of this (its canonical
  // link would name the index while describing a different page).
  // An ungated share-token link gets the author-chosen card only (see prepareShareTokenMeta).
  const shareMeta = isSubPage
    ? null
    : !isShare && isOpenPublic
      ? prepareShareMeta({
          title: plainTitle(artifact.title || SHARED_FALLBACK_TITLE, artifact),
          description: artifact.description,
          bodyForExcerpt: indexHtml,
          canonicalUrl: `${docOrigin}${canonicalPath}`,
          rawUrl: `${docOrigin}${canonicalPath}?format=raw`,
          siteName: process.env.APP_NAME || '',
          image: shareImageFor(artifact),
        })
      : isShare && !artifact.accessGate
        ? shareTokenMeta(artifact)
        : null;
  // Lead-gen targets, both runtime-derived (no hardcoded brand host). The author's share
  // link comes first: it lands on the same tagged marketing page (signup when none is
  // configured), and a signup that follows credits the author (server/referrals/shareLink.ts).
  // Without one, the marketing site with UTM attribution when configured, else a branded
  // fallback. The embed pill falls back to the artifact's canonical page; the own-tab bar
  // falls back to the app root (the viewer is already on the canonical page). The bar only
  // renders for an own-tab open-public artifact.
  const leadVia: ShareLinkVia | null = isEmbed ? 'embed-badge' : isOpenPublic ? 'share-bar' : null;
  const authorLink = leadVia ? await publishedAuthorShareLink(artifact.ownerId, owner, leadVia) : null;
  const marketing = (via: ShareLinkVia) => publishMarketingUrl(via) ?? '';
  const pillHref = isEmbed ? authorLink || marketing('embed-badge') || `${docOrigin}${canonicalPath}` : '';
  const barHref = !isEmbed && isOpenPublic ? authorLink || marketing('share-bar') || `${docOrigin}/` : '';
  // "Save as HTML" on the wrapper - see `exportSelfAuthorizes`. Dropped in embed mode,
  // which is chrome-less by design.
  const exportHtmlHref =
    !isEmbed && exportSelfAuthorizes ? exportHref(isShare ? shareBase : canonicalPath, 'html') : '';
  // A sub-page wrapper drops the comment overlay (pins belong to the index) and the version
  // switcher (only the index is versioned).
  const wrapperArtifact: PublishedArtifactLean = isSubPage
    ? { ...artifact, commentPolicy: 'none', versions: [] }
    : artifact;
  // A CDN-cacheable wrapper (the anonymous open-public render) would count only cache misses, and
  // could never leave out a signed-in owner, so the page reports its own view through the widget
  // to /api/publish/event instead. An embed carries no widget and keeps counting here.
  const pageReportsView = !isEmbed && bundleCacheControl.startsWith('public');
  const byline = isEmbed ? null : await loadOfficialByline(artifact);
  const logoOrigin = officialLogoOrigin(byline);
  const wrapperPage = renderBundleWrapper(
    wrapperArtifact,
    srcdoc,
    requestedVersion,
    isolatedSrc,
    shareMeta,
    !searchIndexable,
    isShare,
    isEmbed,
    pillHref,
    barHref,
    pillHref || barHref ? getBrandName() : '',
    exportHtmlHref,
    // For a sign-up prospect the bar's "Try" link would repeat a CTA the framed page already
    // carries: the gate, or the footer card baked into a gate-less page (full HTML documents).
    !signupGateShown && !(showSignupGate && hasShareFooterCardHtml(indexHtml)),
    signupGateShown,
    pageReportsView,
    byline
  );

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader(
    'Content-Security-Policy',
    buildWrapperCsp(req, isolatedSrc ? artifactHost : '', embedGrants, await signFile.origin(), logoOrigin)
  );
  res.setHeader('Connection-Allowlist', ANY_URL_CONNECTION_ALLOWLIST);
  res.setHeader('Cache-Control', bundleCacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!pageReportsView) {
    bumpViewCount(artifact, req.user as { id?: string } | undefined, req.headers['user-agent'], {
      gateView: gateViewAudit,
      shareTokenEntryId,
    });
  }
  return res.status(200).send(wrapperPage);
});

// Lead-gen livery palette. Reuses the SAME env knobs as the baked share footer
// (buildShareFooterHtml), so a fork rebrands the footer and the wrapper pill/bar
// with one set of vars; defaults are the project palette.
const LIVERY_NAVY = process.env.NEXT_PUBLIC_SHARE_BRAND_NAVY || '#0d1830';
const LIVERY_ORANGE = process.env.NEXT_PUBLIC_SHARE_BRAND_ORANGE || '#F26C1F';
// Material Symbols paths (DesktopWindows, LightMode, DarkMode) for the bar's Page theme control.
const THEME_ICON_SYSTEM =
  'M20 3H4c-1.1 0-2 .9-2 2v11c0 1.1.9 2 2 2h6v2H8v2h8v-2h-2v-2h6c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 13H4V5h16v11z';
const THEME_ICON_LIGHT =
  'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM2 13h2a1 1 0 0 0 0-2H2a1 1 0 0 0 0 2zm18 0h2a1 1 0 0 0 0-2h-2a1 1 0 0 0 0 2zM11 2v2a1 1 0 0 0 2 0V2a1 1 0 0 0-2 0zm0 18v2a1 1 0 0 0 2 0v-2a1 1 0 0 0-2 0zM5.99 4.58a1 1 0 0 0-1.41 1.41l1.06 1.06a1 1 0 0 0 1.41-1.41L5.99 4.58zm12.37 12.37a1 1 0 0 0-1.41 1.41l1.06 1.06a1 1 0 0 0 1.41-1.41l-1.06-1.06zm1.06-10.96a1 1 0 0 0-1.41-1.41l-1.06 1.06a1 1 0 0 0 1.41 1.41l1.06-1.06zM7.05 18.36a1 1 0 0 0-1.41-1.41l-1.06 1.06a1 1 0 0 0 1.41 1.41l1.06-1.06z';
const THEME_ICON_DARK =
  'M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.39 5.39 0 0 1-4.4 2.26 5.4 5.4 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z';
// Whether to ship the project's OWN brand artwork (the bicycle-spoke wordmark) and
// registered mark on the livery. Same opt-in as the baked share footer: a fork does
// NOT ship the upstream logo, and its brand name is not the registered mark, so both
// are gated on this flag (fork -> text wordmark, no (R)).
const LIVERY_BUILTIN_LOGO = process.env.NEXT_PUBLIC_SHARE_BUILTIN_LOGO === 'true';
const LIVERY_REG = LIVERY_BUILTIN_LOGO ? '<span class="b4m-reg">&reg;</span>' : '';

/** Brand mark for the navy bar: the inlined spoke-wheel logo (built-in) or a text
 *  wordmark of the brand name (fork). The logo's white artwork suits the navy bar. */
function liveryBarMark(brandName: string): string {
  return LIVERY_BUILTIN_LOGO
    ? `<span class="b4m-bar-logo">${B4M_HORIZONTAL_LOGO_SVG}</span>`
    : `<strong>${escapeHtml(brandName)}</strong>`;
}

// The page theme menu opens upwards in the bottom bar; here it has to open downwards.
const OFFICIAL_BAR_CSS = `.b4m-obar{position:relative;z-index:2147483647;height:${OFFICIAL_BAR_HEIGHT_PX}px;box-sizing:border-box;display:flex;align-items:center;
  justify-content:space-between;gap:12px;padding:0 16px;background:#fff;color:#111a20;border-bottom:1px solid #e1e6eb;
  font:600 13px/1 ui-sans-serif,system-ui,-apple-system,sans-serif}
.b4m-obar-r{display:flex;align-items:center;gap:10px;flex:none}
.b4m-obar-more{color:inherit;text-decoration:none}
.b4m-obar-more:hover{text-decoration:underline}
.b4m-obar-more:focus-visible{outline:2px solid currentColor;outline-offset:3px;border-radius:4px}
.b4m-obar .b4m-bar-theme{color:inherit}
.b4m-obar .b4m-bar-theme:hover,.b4m-obar .b4m-bar-theme[aria-expanded="true"]{color:inherit;background:rgba(127,127,127,.16)}
.b4m-obar .b4m-bar-theme:focus-visible{outline-color:currentColor}
.b4m-obar .b4m-theme-menu{left:auto;right:0;bottom:auto;top:calc(100% + 8px)}
@media (prefers-color-scheme:dark){.b4m-obar{background:#151a1d;color:#eef2f5;border-color:#2a3238}}
@media (max-width:600px){.b4m-obar{padding:0 12px}.b4m-obar-more{display:none}}`;

/**
 * Minimal trusted wrapper page hosting the bundle in an iframe. Its only script is the
 * first-party widget (`/api/publish/widget`), which binds the comment overlay when the
 * artifact has comments and, on every non-embed wrapper, the "Save as PDF" button - the
 * button asks the frame to print ITSELF, because printing the wrapper captures only the
 * frame's visible first screen. Two isolation modes:
 *   - Approach B (`isolatedSrc` set): a CROSS-ORIGIN `<iframe src={isolatedSrc}>` to
 *     `{publicId}.usercontent.app.<domain>`. The separate origin is the isolation boundary;
 *     `allow-same-origin` is SAFE here (resolves to the usercontent origin, not the app).
 *   - Fallback (no isolatedSrc - SERVER_DOMAIN unset): the same-origin sandboxed
 *     `srcdoc` model - `VIEWER_SANDBOX` WITHOUT `allow-same-origin` (opaque origin;
 *     NEVER add allow-same-origin here - it would reclaim the app origin -> ATO).
 */
function renderBundleWrapper(
  artifact: PublishedArtifactLean,
  srcdoc: string,
  requestedVersion: string,
  isolatedSrc: string,
  shareMeta: ShareMetaOutput | null,
  noindex: boolean,
  /** Share links only - suppresses Referer so the capability token can't leak outbound. */
  noReferrer: boolean,
  embed = false,
  pillHref = '',
  barHref = '',
  brandName = '',
  /** `?export=html` href for the "Save as HTML" affordance; '' hides it. */
  exportHtmlHref = '',
  /**
   * False when the framed page carries its own CTA (the sign-up gate or the footer card). The
   * bar's "Try" link then ships `hidden` and the widget reveals it for a signed-in viewer.
   */
  barCta = true,
  /** The framed render carries the sign-up gate bridge (see signupGateBridge.ts). */
  gateBridge = false,
  /** The widget reports this page view (`data-b4m-report-view`); the same for every viewer, so cache-safe. */
  reportView = false,
  /** Set on an official post: its bar sits above the frame and replaces the bottom bar. */
  byline: OfficialByline | null = null
): string {
  const titleHtml = escapeHtml(artifact.title || SHARED_FALLBACK_TITLE);
  // HTML attribute escape: inside a double-quoted attribute value only `&` and `"` are
  // unsafe - `<`/`>` are literal data here. Do NOT add them: the srcdoc already contains
  // escaped entities (e.g. `&lt;`), and re-escaping `&` after adding `<`/`>` would corrupt
  // the framed document. Order matters - `&` first so it doesn't double-escape the `&quot;`.
  const srcdocAttr = srcdoc.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  // Approach B: cross-origin src. `allow-same-origin` is REQUIRED (and safe) here - it keeps
  // the framed doc on its usercontent origin (isolated from the app by SOP), which is what
  // lets the bundle load its own `<base>`-relative assets same-origin. Still NO allow-forms
  // (the isolated CSP sets `form-action 'none'`, so it'd be dead capability).
  // Fallback: opaque-origin srcdoc (no allow-same-origin - that would reclaim the app origin).
  // `data-b4m-gate` tells the widget the frame has a gate to drop; without it the widget never
  // sends the frame's untrusted author JS the viewer's signed-in state.
  const gateAttr = gateBridge ? ' data-b4m-gate' : '';
  const iframeTag = isolatedSrc
    ? `<iframe sandbox="${VIEWER_SANDBOX} allow-same-origin" title="${titleHtml}"${gateAttr} src="${escapeHtml(
        isolatedSrc
      )}"></iframe>`
    : `<iframe sandbox="${VIEWER_SANDBOX}" title="${titleHtml}"${gateAttr} srcdoc="${srcdocAttr}"></iframe>`;
  // Hash bridge (srcdoc mode only): forwards the page fragment into the sandboxed
  // bundle (initial deep link + hashchange) and mirrors in-bundle fragment jumps
  // back into the address bar. Approach B's wrapper CSP drops 'unsafe-inline', so
  // isolated embeds skip it - in-bundle # clicks still scroll via the injected
  // helper (fragmentNav.ts); only address-bar deep links stay a known gap there.
  const hashBridge = isolatedSrc ? '' : `\n<script>${HASH_BRIDGE_JS}</script>`;
  // The comment overlay lives in this trusted wrapper (app origin), floating over the
  // sandboxed iframe - never inside it (the opaque-origin bundle can't read the token).
  const overlay = buildAnnotateOverlayHtml(artifact);
  // The one script on the wrapper, and the only one the Approach-B wrapper CSP admits.
  // Emitted for every non-embed render, not just commented ones: it also binds "Save as
  // PDF" (the mount node above stays conditional, and the widget no-ops without it).
  // `data-b4m-count-view` asks the widget to report a signed-in viewer to /api/publish/view,
  // which this navigation cannot identify. Only until one verified view lands: the Published
  // gear needs just one, and each report costs the viewer a refresh-token exchange.
  const countView = (artifact.verifiedExternalViewCount ?? 0) === 0 ? ' data-b4m-count-view' : '';
  const reportViewAttr = reportView ? ' data-b4m-report-view' : '';
  const widgetScript = embed ? '' : `\n<script src="/api/publish/widget"${countView}${reportViewAttr} defer></script>`;
  // Abuse-report affordance: a plain anchor floats over the iframe. It is a
  // top-level navigation (not blocked by the wrapper's script-src/form-action CSP) to
  // the app-origin report flow. The bundle in the opaque-origin iframe can't reach it.
  const reportHref = `/report/${encodeURIComponent(artifact.publicId)}`;
  const versionBar = buildVersionSwitcherHtml(artifact, requestedVersion);
  const metaHead = shareMeta ? `\n${shareMeta.metaTags}\n${shareMeta.alternateLink}` : '';
  const noindexHead = `${noindex ? `\n${NOINDEX_META}` : ''}${noReferrer ? `\n${NO_REFERRER_META}` : ''}`;
  const noscriptBody = shareMeta ? `\n${shareMeta.noscriptBody}` : '';
  // Embedded render drops the interactive chrome (version switcher + comment
  // overlay) so the widget is just the content. The canonical link back to the
  // real page is already emitted for open-public renders via shareMeta.
  const chromeBody = embed ? '' : `\n${overlay}\n${versionBar}`;

  // Lead-gen livery. The bundle's own "powered-by" footer is baked into the CONTENT
  // and absent from externally-built bundles, so the wrapper carries brand itself:
  //   - embed (chrome-less): a small floating "Built with {brand}" pill.
  //   - own-tab open-public: a persistent bottom bar with a "Try {brand}" CTA
  //     (Anthropic-style); the iframe is shortened so the bar covers nothing.
  // Both are top-level links (CSP-safe, no JS); only "Save as PDF" alongside them needs
  // the widget. barPresent also relocates the Report affordance INTO the bar and lifts
  // the version switcher above it.
  const brandBadge =
    embed && pillHref && brandName
      ? `\n<a class="b4m-brand" href="${escapeHtml(pillHref)}" rel="noopener" target="_top">Built with ${escapeHtml(
          brandName
        )}${LIVERY_REG}</a>`
      : '';
  const officialBarPresent = !embed && !!byline;
  const barPresent = !embed && !byline && !!barHref && !!brandName;
  // Plain top-level `download` anchor - no JS, so it works under the tightened
  // Approach-B wrapper CSP (script-src admits only the first-party widget).
  const barExport = exportHtmlHref
    ? `\n    <a class="b4m-bar-export" href="${escapeHtml(exportHtmlHref)}" download target="_top">Save as HTML</a>`
    : '';
  // "Save as PDF" prints the LIVE frame document via the widget, so unlike `?export=` it
  // needs no re-authorization and rides along on every own-tab render. `hidden` until the
  // widget binds it - a button that does nothing without JS is worse than no button.
  const barPrint = `\n    <button class="b4m-bar-print" type="button" hidden>Save as PDF</button>`;
  // Page theme (System / Light / Dark): `hidden` until the widget hears from the frame's theme
  // bridge (packages/server-utils/src/services/publish/themeBridge.ts) that the artifact has
  // prefers-color-scheme rules - an artifact with one theme gets no control that does nothing.
  const themeIcon = (name: 'system' | 'light' | 'dark', path: string) =>
    `<svg class="b4m-ti-${name}" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="${path}"/></svg>`;
  const themeIcons = (
    [
      ['system', THEME_ICON_SYSTEM],
      ['light', THEME_ICON_LIGHT],
      ['dark', THEME_ICON_DARK],
    ] as const
  ).map(([name, path]) => themeIcon(name, path));
  const themeItem = (mode: 'system' | 'light' | 'dark', label: string, icon: string) =>
    `<button type="button" role="menuitemradio" aria-checked="false" tabindex="-1" data-b4m-theme="${mode}">${icon}<span>${label}</span><span class="b4m-theme-check" aria-hidden="true">&#10003;</span></button>`;
  const barTheme = `\n    <span class="b4m-theme" hidden>
    <button class="b4m-bar-theme" type="button" aria-label="Page theme" title="Page theme" aria-haspopup="menu" aria-expanded="false" data-b4m-theme-mode="system">${themeIcons.join('')}</button>
    <span class="b4m-theme-menu" role="menu" aria-label="Page theme" hidden>${themeItem('system', 'System', themeIcons[0])}${themeItem('light', 'Light', themeIcons[1])}${themeItem('dark', 'Dark', themeIcons[2])}</span>
    </span>`;
  const bar = barPresent
    ? `\n<div class="b4m-bar">
  <span class="b4m-bar-l"><span class="b4m-bar-w">Built with </span>${liveryBarMark(brandName)}${LIVERY_REG}</span>
  <input type="checkbox" id="b4m-more" class="b4m-bar-toggle">
  <span class="b4m-bar-r">${barTheme}
    <label for="b4m-more" class="b4m-bar-more" aria-label="More actions"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg></label>
    <span class="b4m-bar-menu">${barPrint}${barExport}
    <a class="b4m-bar-report" href="${reportHref}" rel="nofollow" target="_top">Report</a>
    </span>
    <a class="b4m-bar-cta" href="${escapeHtml(barHref)}" target="_blank" rel="noopener noreferrer"${
      barCta ? '' : ' hidden'
    }>Try ${escapeHtml(brandName)}${LIVERY_REG} &rarr;</a>
  </span>
</div>`
    : '';
  // Drawn here, outside the sandboxed frame, so the page's own content can neither imitate nor cover it.
  const officialCta =
    barHref && brandName
      ? `<a class="b4m-bar-cta" href="${escapeHtml(barHref)}" target="_blank" rel="noopener noreferrer"${
          barCta ? '' : ' hidden'
        }>Try ${escapeHtml(brandName)}${LIVERY_REG}</a>`
      : '';
  const morePosts = byline?.feedPath
    ? `<a class="b4m-obar-more" href="${escapeHtml(byline.feedPath)}" target="_top">More posts</a>`
    : '';
  const officialBar =
    officialBarPresent && byline
      ? `<header class="b4m-obar">${renderOfficialByline(byline)}<span class="b4m-obar-r">${morePosts}${barTheme}${officialCta}</span></header>\n`
      : '';
  const floatingExport = exportHtmlHref
    ? `<a class="b4m-export" href="${escapeHtml(exportHtmlHref)}" download target="_top">&#8681; HTML</a>`
    : '';
  const floatingPrint = embed ? '' : `<button class="b4m-print" type="button" hidden>&#8681; PDF</button>`;
  const floatingReport = barPresent
    ? ''
    : `\n<div class="b4m-actions">${floatingPrint}${floatingExport}<a class="b4m-report" href="${reportHref}" rel="nofollow" target="_top">&#9873; Report</a></div>`;
  const iframeHeight = officialBarPresent
    ? `calc(100vh - ${OFFICIAL_BAR_HEIGHT_PX}px)`
    : barPresent
      ? 'calc(100vh - 52px)'
      : '100vh';
  const officialCss = officialBarPresent ? `\n${OFFICIAL_BYLINE_CSS}\n${OFFICIAL_BAR_CSS}` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">${noindexHead}
<title>${titleHtml}</title>${metaHead}
<style>html,body{margin:0;padding:0;height:100%}iframe{border:0;display:block;width:100%;height:${iframeHeight}}
.b4m-actions{position:fixed;bottom:10px;right:10px;z-index:2147483647;display:flex;gap:8px}
.b4m-report,.b4m-export,.b4m-print{font:500 11px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;
  color:#cbd5e1;background:rgba(13,24,48,.78);padding:5px 9px;border-radius:8px;text-decoration:none;backdrop-filter:blur(4px)}
.b4m-print{border:0;cursor:pointer}
.b4m-report:hover,.b4m-export:hover,.b4m-print:hover{color:#fff;background:rgba(13,24,48,.95)}
.b4m-bar-print[hidden],.b4m-print[hidden],.b4m-bar-cta[hidden]{display:none}
.b4m-brand{position:fixed;bottom:10px;left:10px;z-index:2147483647;font:600 11px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;
  color:#fff;background:${LIVERY_ORANGE};padding:6px 11px;border-radius:8px;text-decoration:none;box-shadow:0 2px 10px rgba(0,0,0,.28)}
.b4m-brand:hover{filter:brightness(1.07)}
.b4m-bar{position:fixed;left:0;right:0;bottom:0;height:52px;box-sizing:border-box;z-index:2147483647;display:flex;
  align-items:center;justify-content:space-between;gap:12px;padding:0 16px;background:${LIVERY_NAVY};color:#e2e8f0;
  border-top:1px solid rgba(255,255,255,.12);font:600 13px/1 ui-sans-serif,system-ui,-apple-system,sans-serif}
.b4m-bar strong{color:#fff}
.b4m-bar-l{display:flex;align-items:center;gap:7px}
.b4m-bar-logo{display:inline-flex;align-items:center}
.b4m-bar-logo svg{height:22px;width:auto;display:block}
.b4m-reg{font-size:.62em;vertical-align:super;font-weight:400;margin-left:1px}
.b4m-bar-r{display:flex;align-items:center;gap:14px}
.b4m-bar-report,.b4m-bar-export,.b4m-bar-print{color:#94a3b8;text-decoration:none;font-weight:500;font-size:12px}
.b4m-bar-print{background:none;border:0;padding:0;cursor:pointer;font-family:inherit}
.b4m-bar-report:hover,.b4m-bar-export:hover,.b4m-bar-print:hover{color:#cbd5e1}
.b4m-bar-cta{padding:8px 14px;border-radius:9px;background:${LIVERY_ORANGE};color:#fff;font-weight:700;text-decoration:none;white-space:nowrap}
.b4m-bar-cta:hover{filter:brightness(1.07)}
.b4m-bar-menu{display:flex;align-items:center;gap:14px}
.b4m-theme{position:relative;display:inline-flex}
.b4m-theme[hidden],.b4m-theme-menu[hidden]{display:none}
.b4m-bar-theme{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:0;border-radius:8px;
  background:none;color:#94a3b8;cursor:pointer}
.b4m-bar-theme:hover,.b4m-bar-theme[aria-expanded="true"]{color:#fff;background:rgba(255,255,255,.08)}
.b4m-bar-theme:focus-visible{outline:2px solid #fff;outline-offset:-2px}
.b4m-bar-theme svg{width:18px;height:18px;display:none}
.b4m-bar-theme[data-b4m-theme-mode="system"] .b4m-ti-system,.b4m-bar-theme[data-b4m-theme-mode="light"] .b4m-ti-light,
.b4m-bar-theme[data-b4m-theme-mode="dark"] .b4m-ti-dark{display:block}
.b4m-theme-menu{position:absolute;left:0;bottom:calc(100% + 10px);display:flex;flex-direction:column;min-width:160px;padding:4px 0;
  background:${LIVERY_NAVY};border:1px solid rgba(255,255,255,.14);border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.35)}
.b4m-theme-menu button{display:flex;align-items:center;gap:10px;min-height:40px;padding:0 16px;border:0;background:none;color:#cbd5e1;
  font:500 13px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;text-align:left;cursor:pointer}
.b4m-theme-menu button:hover,.b4m-theme-menu button:focus-visible{background:rgba(255,255,255,.08);color:#fff;outline:none}
.b4m-theme-menu svg{width:16px;height:16px;opacity:.8;flex:none}
.b4m-theme-check{margin-left:auto;padding-left:12px;color:${LIVERY_ORANGE};visibility:hidden}
.b4m-theme-menu [aria-checked="true"]{color:#fff}
.b4m-theme-menu [aria-checked="true"] .b4m-theme-check{visibility:visible}
.b4m-bar-more{display:none;align-items:center;justify-content:center;width:40px;height:40px;border-radius:8px;color:#cbd5e1;cursor:pointer}
.b4m-bar-toggle{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}
.b4m-bar-toggle:focus-visible~.b4m-bar-r .b4m-bar-more{outline:2px solid #fff;outline-offset:-2px}
@media (max-width:600px){
.b4m-bar{padding:0 12px}
.b4m-bar-w{display:none}
.b4m-bar-r{gap:6px}
.b4m-bar-more{display:inline-flex}
.b4m-bar-theme{width:40px;height:40px}
.b4m-bar-menu{display:none;position:absolute;right:12px;bottom:calc(100% + 6px);flex-direction:column;align-items:stretch;gap:0;
  background:${LIVERY_NAVY};border:1px solid rgba(255,255,255,.14);border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.35);padding:4px 0;min-width:160px}
.b4m-bar-toggle:checked~.b4m-bar-r .b4m-bar-menu{display:flex}
.b4m-bar-menu>*{display:flex;align-items:center;min-height:40px;padding:0 16px;font-size:13px;color:#cbd5e1;text-align:left;box-sizing:border-box}
.b4m-bar-menu>[hidden]{display:none}
}
.b4m-ver{position:fixed;bottom:${barPresent ? '62px' : '10px'};left:10px;z-index:2147483647;display:flex;align-items:center;gap:8px;
  font:500 11px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;color:#cbd5e1;background:rgba(13,24,48,.78);
  padding:5px 9px;border-radius:8px;backdrop-filter:blur(4px)}
.b4m-ver a{color:#8ab4ff;text-decoration:none;font-weight:600}
.b4m-ver .b4m-vd{opacity:.4}${officialCss}</style>
</head>
<body>
${officialBar}${iframeTag}${hashBridge}${chromeBody}${brandBadge}${floatingReport}${bar}${widgetScript}
${noscriptBody}
</body>
</html>`;
}

/**
 * Version switcher (shown only when >1 version). Plain top-level-navigation
 * anchors to `?v={sha}` (latest drops the param) - no script, matching the
 * report affordance. Only index.html is versioned; assets stay current.
 */
function buildVersionSwitcherHtml(artifact: PublishedArtifactLean, requestedVersion: string): string {
  // Dedup by sha at read time (keep first occurrence / order). The write-side
  // dedup isn't concurrency-safe - two concurrent finalizes (finalize takes no
  // revise lock) could push the same sha twice - so collapsing here keeps the
  // ordinal math and the prev/next/latest links correct regardless.
  const seen = new Set<string>();
  const versions = (artifact.versions ?? []).filter(v => {
    if (seen.has(v.sha256Index)) return false;
    seen.add(v.sha256Index);
    return true;
  });
  if (versions.length < 2) return '';
  const latestSha = versions[versions.length - 1].sha256Index;
  const currentSha = requestedVersion || artifact.sha256Index || latestSha;
  const idxRaw = versions.findIndex(v => v.sha256Index === currentSha);
  const idx = idxRaw === -1 ? versions.length - 1 : idxRaw;
  const base = buildPublishUrlPath(artifact.tier, artifact.scopeId, artifact.slug);
  const hrefFor = (sha: string) => escapeHtml(sha === latestSha ? base : `${base}?v=${encodeURIComponent(sha)}`);
  const link = (sha: string | undefined, label: string) =>
    sha ? `<a target="_top" href="${hrefFor(sha)}">${label}</a>` : `<span class="b4m-vd">${label}</span>`;
  const prev = idx > 0 ? versions[idx - 1].sha256Index : undefined;
  const next = idx < versions.length - 1 ? versions[idx + 1].sha256Index : undefined;
  const latestTag = idx === versions.length - 1 ? ' (latest)' : '';
  return (
    `<div class="b4m-ver">` +
    link(prev, '◀') +
    `<span>v${idx + 1} of ${versions.length}${latestTag}</span>` +
    link(next, '▶') +
    (latestTag ? '' : ` ${link(latestSha, 'latest')}`) +
    `</div>`
  );
}

/**
 * CSP for the bundle wrapper AND the public loader shell. A `srcdoc` iframe INHERITS the
 * embedder's CSP (HTML spec: about:srcdoc documents inherit the parent policy and can only
 * further restrict it via their own <meta>), so this single header must permit what the
 * BUNDLE needs (inline scripts + the blessed libs + app-origin/data: assets + the public-tier
 * <base>), not just the wrapper. That is safe: the wrapper/shell are fully server-generated
 * with no injection vector, and the opaque sandbox origin - not this CSP - is the ATO boundary.
 * The values derive only from the (allowlisted) Host/proto headers - no credentials - so the
 * shell (returned pre-gate for a no-credential navigation) can reuse the same policy.
 */
/**
 * CSP for the bundle served on its ISOLATED per-artifact origin (Approach B). Author inline
 * JS is ALLOWED here - the isolation boundary is the separate origin (its own SOP partition,
 * no access to the app token), NOT script-stripping. `'self'` is the usercontent origin, so
 * the bundle's own assets + inline scripts run; blessed libs load from the app host. connect-src
 * is restricted to 'self' (the bundle has no app credentials, but we still bound beaconing).
 * frame-ancestors permits ONLY the exact app host that renders the wrapper - `app.<domain>`
 * (PUBLISH_HOST). It intentionally uses NO wildcard: the isolated origins are
 * nested under the app host (`*.usercontent.app.<domain>`), so a `*.app.<domain>` source would
 * SUFFIX-MATCH every bundle host (CSP host wildcards match any subdomain depth), re-permitting
 * bundle-on-bundle clickjacking. An exact host can't match a bundle origin, so one published
 * bundle can never frame another. If a deployment ever serves the wrapper from additional
 * hosts, enumerate them here explicitly rather than reintroducing a wildcard.
 */
/**
 * frame-ancestors suffix for an open-public artifact's embed allowlist. Each
 * entry is already a normalized exact https origin (validateEmbedOrigins), never
 * a wildcard, so appending them preserves the no-wildcard property that keeps one
 * bundle from framing another. Empty string when there are no grants.
 */
function embedGrantsSuffix(embedOrigins: string[]): string {
  return embedOrigins.length ? ` ${embedOrigins.join(' ')}` : '';
}

function buildIsolatedBundleCsp(req: Request, embedOrigins: string[] = [], signedOrigin = ''): string {
  const appHost = PUBLISH_HOST ? `https://${PUBLISH_HOST}` : '';
  const appHostSrc = appHost ? ` ${appHost}` : '';
  const blessedScriptSrc = buildBundleScriptSrc(req.headers.host, req.headers['x-forwarded-proto']);
  // frame-ancestors is evaluated against EVERY ancestor in the chain, not just the
  // direct parent. When an external site embeds the wrapper, the embedder is an
  // ancestor of THIS isolated bundle too, so its origin must be listed here as well
  // as on the wrapper - otherwise the browser blocks the nested bundle frame.
  const grants = embedGrantsSuffix(embedOrigins);
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'self' ${blessedScriptSrc}`,
    `style-src 'unsafe-inline' 'self'${appHostSrc} https://fonts.googleapis.com`,
    `img-src 'self' data:${appHostSrc}${signedOrigin ? ` ${signedOrigin}` : ''}`,
    `media-src 'self' data:${appHostSrc}${signedOrigin ? ` ${signedOrigin}` : ''}`,
    `font-src 'self' data:${appHostSrc} https://fonts.gstatic.com`,
    "connect-src 'self'",
    "base-uri 'self'",
    "form-action 'none'",
    appHost ? `frame-ancestors ${appHost}${grants}` : `frame-ancestors 'self'${grants}`,
  ].join('; ');
}

function buildWrapperCsp(
  req: Request,
  artifactHost?: string,
  embedOrigins: string[] = [],
  /** Storage origin of signed file links (see signedFiles.ts); the srcdoc inherits this CSP. */
  signedOrigin = '',
  /** Origin of the publishing organization's logo when the page's own origin does not serve it. */
  logoOrigin = ''
): string {
  const docOrigin = resolveDocOrigin(req.headers.host, req.headers['x-forwarded-proto']);
  // Approach B: the wrapper embeds the bundle via a cross-origin iframe to the artifact's
  // isolated host, so frame-src must permit it. Only the exact per-artifact host is added.
  const frameSrc = artifactHost ? `frame-src 'self' https://${artifactHost}` : "frame-src 'self'";
  // App host derived from PUBLISH_HOST (SERVER_DOMAIN, no brand fallback). Empty when
  // unconfigured; `appHostSrc` then contributes nothing rather than a bare `https://` token.
  const appHost = PUBLISH_HOST ? `https://${PUBLISH_HOST}` : '';
  const appHostSrc = appHost ? ` ${appHost}` : '';
  // blessed libs at both the document origin and the canonical app host.
  const blessedScriptSrc = buildBundleScriptSrc(req.headers.host, req.headers['x-forwarded-proto']);
  // The trusted first-party widget (comment overlay + the Save as PDF button) loads from
  // /api/publish/widget on the app origin (and doc origin for preview/staging hosts).
  // Allowlisted explicitly - it runs in the wrapper (parent), never the sandboxed bundle.
  // The app-host variant is added only when PUBLISH_HOST is configured.
  const widgetSrc = `${docOrigin}/api/publish/widget${appHost ? ` ${appHost}/api/publish/widget` : ''}`;
  // script-src: in Approach B (artifactHost set) the bundle runs on its OWN cross-origin
  // iframe, so the wrapper carries NO inline scripts and NO bundle libs - tighten to just the
  // external widget (drop 'unsafe-inline' + blessed libs -> smaller XSS blast radius). In the
  // srcdoc fallback (and the loader shell, which passes no artifactHost) the bundle inherits
  // this CSP, so it must still permit the bundle's inline scripts + blessed libs.
  const scriptSrc = artifactHost ? widgetSrc : `'unsafe-inline' ${blessedScriptSrc} ${widgetSrc}`;
  return [
    "default-src 'none'",
    frameSrc,
    `script-src ${scriptSrc}`,
    `style-src 'unsafe-inline' ${docOrigin}${appHostSrc} https://fonts.googleapis.com`,
    `img-src data: ${docOrigin}${appHostSrc}${signedOrigin ? ` ${signedOrigin}` : ''}${logoOrigin ? ` ${logoOrigin}` : ''}`,
    `media-src data: ${docOrigin}${appHostSrc}${signedOrigin ? ` ${signedOrigin}` : ''}`,
    `font-src data: ${docOrigin}${appHostSrc} https://fonts.gstatic.com`,
    `connect-src ${docOrigin}${appHostSrc}`,
    `base-uri ${docOrigin}${appHostSrc}`,
    "form-action 'none'",
    // App host derived from PUBLISH_HOST; 'self' alone when unconfigured. Embed
    // grants (open-public only) are appended so an allowlisted external site can
    // frame the wrapper - the isolated bundle CSP lists them too (ancestor chain).
    PUBLISH_HOST
      ? `frame-ancestors 'self' ${appHost}${embedGrantsSuffix(embedOrigins)}`
      : `frame-ancestors 'self'${embedGrantsSuffix(embedOrigins)}`,
  ].join('; ');
}

/**
 * CSP for a reply's embedded-artifact sub-document (`/p/r/{publicId}?a={i}`). Author inline JS
 * is ALLOWED here (an HTML/SVG artifact is meant to run), but the `sandbox` directive
 * forces an OPAQUE origin with NO `allow-same-origin` - so even a DIRECT navigation
 * to this URL can never read the app origin's token/cookies (the sandbox, not script-src, is the
 * ATO boundary, exactly as on the bundle path). Blessed libs load from their absolute app-host
 * URLs (renderSandboxedBundle absolutizes them); everything else is self-contained/data:.
 */
function buildReplyArtifactCsp(req: Request): string {
  const blessedScriptSrc = buildBundleScriptSrc(req.headers.host, req.headers['x-forwarded-proto']);
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${blessedScriptSrc}`.trim(),
    withAppHost("style-src 'unsafe-inline'") + ' https://fonts.googleapis.com',
    withAppHost("img-src 'self' data:"),
    withAppHost("media-src 'self' data:"),
    withAppHost("font-src 'self'") + ' https://fonts.gstatic.com',
    "connect-src 'self'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    // Opaque origin even on direct navigation; allow-scripts re-enables the artifact's own JS.
    `sandbox ${VIEWER_SANDBOX}`,
  ].join('; ');
}

// -- Types ---------------------------------------------------------------------
interface PublishedArtifactLean {
  ownerOnly?: boolean;
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  publishedAs: PublishedAs | null | undefined;
  title: string;
  description?: string;
  /** Publisher's link-card image (see shareImageFor). */
  shareImageUrl?: string;
  visibility: PublishVisibility;
  /** Optional gate on top of `public` (issue #383). passphraseHash is select:false
   *  on the schema, so it never appears in this lean read. */
  accessGate?: { kind: 'passphrase' | 'domain'; allowedDomains?: string[] } | null;
  /** The org an organization-visible user or project page is shared with (organizationAudience.ts). */
  organizationId?: string | null;
  /** External https origins allowed to frame this artifact (open-public only).
   *  Appended to frame-ancestors on both the wrapper and the isolated bundle. */
  embedOrigins?: string[];
  commentPolicy?: 'none' | 'open' | 'restricted';
  /** Owner opt-in to search-engine indexing. Absent on rows predating the field,
   *  which reads as false - the safe direction (see the model's field comment). */
  discoverable?: boolean;
  ownerId: string;
  storageKeyPrefix: string;
  indexObjectPath?: string | null;
  manifest: Array<{ path: string; mimeType: string; size?: number }>;
  renderedBody?: string;
  /** Snapshot of the source reply's citables, so a `b4m_map` fence in `renderedBody` resolves
   *  even after the source Quest changes or is deleted. Reply source only. */
  citables?: CitableSource[];
  source: { kind: 'bundle' | 'reply' | 'fabfile' };
  /** Legacy single share link; still the source of truth during the rollout. */
  shareToken?: string | null;
  /** The stored share links (live plus retained revoked ones). Only the entry that served THIS request is counted. */
  shareTokens?: PublishedArtifactShareToken[];
  sha256Index?: string;
  versions?: Array<{ sha256Index: string }>;
  externalViewCount?: number;
  verifiedExternalViewCount?: number;
}

// -- Helpers -----------------------------------------------------------------
/** Join paths into a comma-separated header value, capped at maxLen chars (adds a `...(+N)` tail). */
function truncateHeaderList(paths: string[], maxLen: number): string {
  const full = paths.join(', ');
  if (full.length <= maxLen) return full;
  const kept: string[] = [];
  let len = 0;
  for (let i = 0; i < paths.length; i++) {
    const add = (kept.length ? 2 : 0) + paths[i].length;
    if (len + add > maxLen - 16) break; // reserve room for the `...(+N more)` tail
    kept.push(paths[i]);
    len += add;
  }
  return `${kept.join(', ')} ...(+${paths.length - kept.length} more)`;
}

function cacheControlFor(visibility: PublishVisibility): string {
  // Public pages stay cacheable for performance. Immediacy on removal comes from
  // an explicit CloudFront invalidation (takedown / delete / visibility-downgrade
  // call invalidatePublishCdn), so the shared cache can keep a long s-maxage. We
  // still DROP stale-while-revalidate (the old `=86400` let a removed page serve
  // stale for a day) and keep the per-viewer browser window short (max-age=60) as
  // the backstop if an invalidation is ever skipped/throttled.
  if (visibility === 'public') return 'public, max-age=60, s-maxage=3600';
  return 'private, no-store, must-revalidate';
}

/** Record view analytics and verified reward evidence after page admission.
 * The signed-in owner and crawlers count nowhere; an anonymous owner cannot be told apart and counts.
 * Writes are best-effort so analytics failures do not interrupt serving a page.
 * Bundle browser navigations also report their authenticated view via /api/publish/view.
 * A cacheable open-public bundle wrapper is not counted here: its page reports the view itself.
 * Anonymous views never count as external: without a credential the owner cannot be told apart.
 */
function bumpViewCount(
  artifact: { publicId: string; ownerId: string; verifiedExternalViewCount?: number },
  viewer: { id?: string } | undefined,
  userAgent?: string,
  opts: {
    // #408: when the served view passed a gate, record per-account attribution
    // alongside the aggregate counter. Only set for authenticated gate views.
    gateView?: { gateKind: 'domain'; sourceIp?: string; viewerEmailDomain?: string };
    // #3255: `_id` of the shareTokens[] entry this request resolved through, when the request
    // came in on a share link and that entry exists. Absent for /p/* views and for pre-backfill
    // rows, whose only link is the legacy scalar and so has no id to count against.
    shareTokenEntryId?: Types.ObjectId;
  } = {}
): void {
  const { gateView, shareTokenEntryId } = opts;
  const isAuthed = !!viewer?.id;
  const isOwner = isAuthed && String(viewer!.id) === String(artifact.ownerId);
  const isCrawler = isCrawlerUserAgent(userAgent);
  const signedInOther = isAuthed && !isOwner && !isCrawler;
  // The per-link counter needs its own definition, NOT externalViewCount's: a share link exists
  // so the viewer does NOT sign in, so requiring authentication would leave it at zero forever.
  // Anonymous-inclusive and crawler-excluded; owner-excluded only when the owner is
  // AUTHENTICATED, since `isOwner` needs a credential to compare - an anonymous owner opening
  // their own link is indistinguishable from a stranger and does count. Acceptable here (unlike
  // for externalViewCount, where it was a credit-reward bypass): a per-link count is a
  // vanity/diagnostic number that grants nothing.
  const countsAsShareView = !!shareTokenEntryId && !isOwner && !isCrawler;
  // Neither the owner nor a crawler is an audience, so no counter moves for them.
  void (async () => {
    if (isOwner || isCrawler) return;
    const countsAsExternal =
      signedInOther &&
      (await hasQualifyingSocialParty(String(artifact.ownerId), [String(viewer!.id)]).catch(() => false));
    if (countsAsExternal) void recordVerifiedView(artifact, String(viewer!.id), true).catch(() => undefined);
    const inc: Record<string, number> = countsAsExternal ? { viewCount: 1, externalViewCount: 1 } : { viewCount: 1 };
    const now = new Date();
    await recordPublishedArtifactView(
      { publicId: artifact.publicId },
      countsAsShareView
        ? {
            inc: { ...inc, 'shareTokens.$[entry].viewCount': 1 },
            set: { 'shareTokens.$[entry].lastViewedAt': now },
            arrayFilters: [{ 'entry._id': shareTokenEntryId }],
          }
        : { inc },
      now
    );
  })().catch(() => undefined);
  // Audit non-owner authenticated gate views only: the point is who OTHER than the
  // owner reached a gated artifact, and the owner bypasses their own gate anyway.
  if (gateView && viewer?.id && !isOwner) {
    void recordGatedView({
      publicId: artifact.publicId,
      viewerId: String(viewer.id),
      gateKind: gateView.gateKind,
      viewerEmailDomain: gateView.viewerEmailDomain,
      sourceIp: gateView.sourceIp,
      userAgent,
    });
  }
}

/**
 * Serve a plain-text alternate for a public artifact (?format=raw). Author-supplied text is
 * inert as text/plain, but we still emit `default-src 'none'; sandbox` + nosniff so a UA
 * that ignored the type couldn't parse it as HTML on the app origin. Callers must gate on
 * `visibility === 'public'` and pass the already-plain body (post-HTML-strip for bundles,
 * as-is for reply/fabfile renderedBody).
 */
function sendRawArtifact(
  res: Response,
  artifact: PublishedArtifactLean,
  body: string,
  viewer: { id?: string } | undefined,
  userAgent?: string
): void {
  const title = plainTitle(artifact.title || SHARED_FALLBACK_TITLE, artifact);
  const description = artifact.description?.trim();
  const parts = [`# ${title}`];
  if (description) parts.push('', description);
  const trimmedBody = body.trim();
  if (trimmedBody) parts.push('', trimmedBody);
  const content = parts.join('\n') + '\n';
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Reached only for OPEN-public artifacts (every ?format=raw caller now guards
  // on !isOpenPublic), so the shared-cacheable public policy is correct here.
  res.setHeader('Cache-Control', cacheControlFor('public'));
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  bumpViewCount(artifact, viewer, userAgent);
  res.status(200).send(content);
}

/**
 * Send an `?export=` payload as a downloaded file.
 *
 * `Content-Disposition: attachment` + `nosniff` + `default-src 'none'; sandbox` is what
 * makes it safe to hand author-controlled HTML back on the APP origin: the browser saves
 * the bytes instead of parsing them as a document, so they never execute here (the same
 * reasoning as the `?raw=1` text/plain response, which cannot use attachment because the
 * loader shell fetch()es it). Callers must have cleared the visibility gate first.
 */
function sendExport(
  res: Response,
  format: PublishExportFormat,
  title: string,
  body: string,
  cacheControl: string
): void {
  res.setHeader('Content-Type', EXPORT_CONTENT_TYPE[format]);
  // exportFilename is ASCII and quote-free by construction, so no header escaping is needed.
  res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(title || 'artifact', format)}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', cacheControl);
  res.status(200).send(body);
}

/**
 * Extract embedded artifacts for the viewer, in DOCUMENT order. Parser choice is kind-dependent:
 * - reply: `parseArtifactsWithFallback` also promotes fenced code / bare-HTML docs to artifacts,
 *   matching the in-app render of agent markdown.
 * - fabfile: `parseArtifacts` (explicit `<artifact>` blocks ONLY). A fabfile is literal file text,
 *   so a ```code``` fence in an uploaded markdown file is file content, not an artifact, and must
 *   stay verbatim in the <pre> - fence promotion would wrongly hoist it into a card.
 * Both parsers return artifacts reverse-sorted by position (a side effect of the back-to-front
 * tag-removal pass); sorting by `startIndex` restores document order. The viewer render and the
 * `?a=` sub-document handler BOTH extract via this helper with the SAME kind, so an iframe's
 * `?a={i}` always indexes the same artifact the viewer framed at slot i.
 */
function extractViewerArtifacts(body: string, kind: string): ArtifactParseResult {
  const result = kind === 'fabfile' ? parseArtifacts(body) : parseArtifactsWithFallback(body);
  return { ...result, artifacts: [...result.artifacts].sort((a, b) => a.startIndex - b.startIndex) };
}

/**
 * Clean a snapshot title for display. A reply that LEADS with an `<artifact ...>` tag was
 * snapshotted with the raw wrapper tag as its title (the reply title derivation took the first line); recover
 * a sensible title from the first named embedded artifact, else the neutral fallback. New
 * publishes no longer hit this (deriveReplyTitle in plainTitle.ts now skips artifact tags), but existing rows do.
 */
function cleanViewerTitle(rawTitle: string | undefined, artifacts: ParsedArtifact[]): string {
  const t = (rawTitle ?? '').trim();
  if (t && !/^<artifact\b/i.test(t)) return t;
  const named = artifacts.find(a => a.title && a.title !== 'Untitled Artifact');
  return named?.title || SHARED_FALLBACK_TITLE;
}

/** An artifact carrying its own JS. Non-global so `.test` stays stateless across calls. */
const ARTIFACT_HAS_SCRIPT = /<script[\s>]/i;

const PRISM_LANG: Record<string, string> = {
  react: 'tsx',
  python: 'python',
  html: 'markup',
  svg: 'markup',
  json: 'json',
  mermaid: 'javascript',
  recharts: 'tsx',
  code: 'javascript',
  javascript: 'javascript',
  typescript: 'typescript',
};

function highlightArtifactCode(content: string, type: string, language?: string): string {
  const lang = (language && Prism.languages[language] ? language : PRISM_LANG[type]) ?? 'javascript';
  const grammar = Prism.languages[lang] ?? Prism.languages.javascript;
  try {
    return Prism.highlight(content, grammar, lang);
  } catch {
    return escapeHtml(content);
  }
}

/**
 * How one embedded artifact renders. Single source of truth so `renderArtifactBlock` and the
 * lead-artifact hero check in `renderViewerPage` can never disagree about what appears:
 * - `sub-document`: an iframe at `?a={index}`, which needs a path whose fresh, credential-free
 *   sub-request re-authorizes (`canFrame`).
 * - `srcdoc`: the document inlined into the frame, so no sub-request happens at all.
 * - `card`: a placeholder, for a type the static viewer cannot host or a document whose JS
 *   would not survive inlining.
 */
type ArtifactRenderMode = 'sub-document' | 'srcdoc' | 'card';

function artifactRenderMode(
  artifact: ParsedArtifact,
  selfPath: string,
  canFrame: boolean,
  standalone: boolean
): ArtifactRenderMode {
  if (artifact.type !== 'html' && artifact.type !== 'svg') return 'card';
  if (standalone) return 'srcdoc';
  if (canFrame && selfPath) return 'sub-document';
  // Bearer-gated page: no `?a=` sub-request can carry the header, but a script-free document
  // renders identically inline. A scripted one would not (see renderArtifactBlock), so: card.
  return ARTIFACT_HAS_SCRIPT.test(artifact.content) ? 'card' : 'srcdoc';
}

/** Whether this artifact renders as a frame rather than a placeholder card. */
function willFrame(artifact: ParsedArtifact, selfPath: string, canFrame: boolean, standalone: boolean): boolean {
  return artifactRenderMode(artifact, selfPath, canFrame, standalone) !== 'card';
}

/** Opaque-origin frame whose document travels in the attribute, so it needs no sub-request. */
function srcdocFrame(titleHtml: string, content: string, extraClass = ''): string {
  // srcdoc attribute escape: inside a double-quoted value only `&` and `"` are unsafe -
  // `<`/`>` are literal data. Escaping them would corrupt the framed document (see the
  // identical note in renderBundleWrapper). `&` first so it can't double-escape `&quot;`.
  const doc = content.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<iframe class="${artifactFrameClass(
    extraClass
  )}" sandbox="${VIEWER_SANDBOX}" title="${titleHtml}" srcdoc="${doc}"></iframe>`;
}

function artifactFrameClass(extraClass: string): string {
  return extraClass ? `b4m-artifact ${extraClass}` : 'b4m-artifact';
}

/**
 * Render one embedded artifact as viewer markup. An HTML/SVG artifact renders in its own
 * SANDBOXED iframe pointed at the `?a={index}` sub-document (so its JS runs isolated on an
 * opaque origin, never on the script-free reply page) - but ONLY when `canFrame` says the
 * sub-request will authorize (see the call site). Every other type (react/code/python/
 * mermaid/recharts) renders as a syntax-highlighted code view so the source is visible behind
 * the sign-up gate. `index` MUST match the position in the same parseArtifactsWithFallback
 * result the `?a` handler indexes into.
 *
 * `standalone` (the `?export=html` download) has no `?a=` route to point at, so an html/svg
 * artifact is inlined as an iframe `srcdoc` instead - same `VIEWER_SANDBOX` opaque-origin
 * posture, but self-contained, so the saved file renders offline.
 *
 * A Bearer-gated page (org/domain visibility, reached through the loader shell) can't frame
 * `?a=` either, since an iframe navigation carries no Authorization header. There it inlines
 * the SAME srcdoc, which is the identical opaque-origin posture minus script execution: the
 * page's `script-src 'none'` CSP is inherited by an about:srcdoc child, so a SCRIPTED artifact
 * would render half-broken (markup and CSS, dead JS) and falls back to a code view instead.
 * Script-free documents (a styled report, an SVG) render fully.
 */
function renderArtifactBlock(
  artifact: ParsedArtifact,
  index: number,
  selfPath: string,
  canFrame: boolean,
  standalone = false,
  opts: { hero?: boolean } = {}
): string {
  const title = escapeHtml(artifact.title || 'Artifact');
  const extraClass = opts.hero ? 'b4m-hero' : '';
  const mode = artifactRenderMode(artifact, selfPath, canFrame, standalone);
  if (mode === 'srcdoc') {
    return srcdocFrame(title, artifact.content, extraClass);
  }
  if (mode === 'sub-document') {
    const src = escapeHtml(`${selfPath}?a=${index}`);
    return `<iframe class="${artifactFrameClass(
      extraClass
    )}" sandbox="${VIEWER_SANDBOX}" loading="lazy" title="${title}" src="${src}"></iframe>`;
  }
  return `<pre class="b4m-code"><code>${highlightArtifactCode(artifact.content, artifact.type, artifact.language)}</code></pre>`;
}

/**
 * Render a reply/fabfile snapshot to a standalone HTML page. Replies are markdown (rendered via
 * marked) with any embedded `<artifact>` blocks extracted: the surrounding prose renders inline,
 * and each HTML/SVG artifact renders in its own sandboxed iframe (non-embeddable types get a
 * placeholder card). A reply that OPENS with a frameable artifact leads with it as a full-bleed
 * hero above the prose; every other reply keeps prose-then-artifacts order. Fabfiles render
 * their literal text as an escaped <pre> in the original order, with only explicit
 * embedded `<artifact>` blocks extracted and framed the same way. The PAGE is served with
 * script-src 'none' so injected markup cannot execute; artifact JS runs only inside the sandbox.
 */
type ViewerShareMetaBuilder = (view: { title: string; excerpt: string }) => ShareMetaOutput;

function renderViewerPage(
  artifact: PublishedArtifactLean,
  opts: {
    noindex: boolean;
    /** Share links only - see NO_REFERRER_META. */
    noReferrer: boolean;
    /** Path this page was reached at, so embedded artifacts frame back through it. */
    selfPath?: string;
    canFrameArtifacts?: boolean;
    /** Formats to offer as footer download links; empty hides the row. */
    exportFormats?: readonly PublishExportFormat[];
    /**
     * The `?export=html` download rather than a served page. A saved file resolves
     * nothing against the app origin, so embedded artifacts inline as `srcdoc` and the
     * served-page-only chrome is dropped: the CSP meta (which exists for the loader
     * shell's srcdoc injection, and would neutralize the inlined artifacts' own JS), the
     * root-relative report link, and the export links themselves.
     */
    standalone?: boolean;
    /** Display name of the artifact owner, shown in the page header. Omitted when unknown. */
    sharedBy?: string;
    /** Set on an official post: replaces the "Shared by" line. */
    byline?: OfficialByline | null;
    /**
     * Show the anonymous-visitor sign-up affordances (header link + prompt card). See
     * shouldShowSignupGate; ignored for a standalone export, which never carries either.
     */
    signupGate?: boolean;
    /** Starter-credit amount the sign-up card advertises; 0 renders no number. */
    starterCredits?: number;
    /** Path the sign-up gate's /register link returns to. */
    signupReturnTo?: string;
    /** Builds the unfurl head from the final viewer title and visible prose/file text. */
    buildShareMeta?: ViewerShareMetaBuilder | null;
  }
): string {
  const {
    noindex,
    noReferrer,
    selfPath = '',
    canFrameArtifacts = false,
    exportFormats = [],
    standalone = false,
    sharedBy,
    byline,
    signupGate = false,
    starterCredits = 0,
    signupReturnTo,
    buildShareMeta = null,
  } = opts;
  const body = replyBodyForExport(artifact);
  let contentHtml: string;
  let excerpt = '';
  let displayTitle = artifact.title || SHARED_FALLBACK_TITLE;
  if (artifact.source.kind === 'reply') {
    const { artifacts, cleanedContent } = extractViewerArtifacts(body, 'reply');
    const article = cleanedContent
      ? sanitizeRenderedHtml(marked.parse(cleanedContent, { async: false }) as string)
      : '';
    excerpt = article;
    const block = (a: ParsedArtifact, i: number, hero = false) =>
      renderArtifactBlock(a, i, selfPath, canFrameArtifacts, standalone, { hero });
    // A reply that LEADS with an html/svg artifact IS that artifact; the prose after it is the
    // text fallback. Hoist that first block above the article as a full-bleed hero, but only if
    // it actually renders as a frame - promoting a placeholder card to hero would be a downgrade.
    // Ordering only; `i` stays the artifact's position in this same parser result, so `?a={i}`
    // still resolves to the block rendered at slot i.
    const leadsWithArtifact =
      /^<artifact\b/i.test(body.trim()) &&
      artifacts.length > 0 &&
      willFrame(artifacts[0], selfPath, canFrameArtifacts, standalone);
    if (leadsWithArtifact) {
      const rest = artifacts
        .slice(1)
        .map((a, i) => block(a, i + 1))
        .join('\n');
      contentHtml = `${block(artifacts[0], 0, true)}${article}${rest}`;
    } else {
      contentHtml = `${article}${artifacts.map((a, i) => block(a, i)).join('\n')}`;
    }
    // A fallback to an embedded artifact's name is a name, not markdown, so only the stored title is plained.
    const viewerTitle = cleanViewerTitle(artifact.title, artifacts);
    displayTitle = viewerTitle === (artifact.title ?? '').trim() ? plainTitle(viewerTitle, artifact) : viewerTitle;
  } else {
    // Fabfile: a file is literal text, not markdown prose, so the non-artifact remainder stays an
    // escaped <pre> (no marked). Only EXPLICIT <artifact> blocks are extracted (parseArtifacts via
    // extractViewerArtifacts('fabfile')) - a code fence in an uploaded file is file content, not an
    // artifact. Embedded html/svg artifacts frame via the same sandboxed `?a=` path as the reply
    // branch, and the SAME parser+kind runs here and in the `?a=` handler, so `?a={i}` resolves to
    // the block rendered at index i.
    const { artifacts, cleanedContent } = extractViewerArtifacts(body, 'fabfile');
    excerpt = artifacts.length === 0 ? body : cleanedContent;
    if (artifacts.length === 0) {
      // No embedded artifacts: render the file body exactly as before, verbatim (parseArtifacts
      // trims cleanedContent, so use the raw body to preserve leading/trailing whitespace).
      contentHtml = `<pre class="b4m-pre">${escapeHtml(body)}</pre>`;
    } else {
      // All non-artifact text collapses into one <pre> rendered BEFORE the artifact frames (same
      // shape as the reply branch's article-then-blocks). So text interleaved between multiple
      // artifacts loses document order; the common case (prose then one trailing artifact) is fine.
      // Revisit if fabfiles ever need interleaved text/artifact authoring.
      const pre = cleanedContent ? `<pre class="b4m-pre">${escapeHtml(cleanedContent)}</pre>` : '';
      const blocks = artifacts
        .map((a, i) => renderArtifactBlock(a, i, selfPath, canFrameArtifacts, standalone))
        .join('\n');
      contentHtml = `${pre}${blocks}`;
    }
    displayTitle = cleanViewerTitle(artifact.title, artifacts);
  }
  const shareMeta = buildShareMeta?.({ title: displayTitle, excerpt }) ?? null;
  const titleHtml = escapeHtml(displayTitle);
  const noindexHead = `${noindex ? `\n${NOINDEX_META}` : ''}${noReferrer ? `\n${NO_REFERRER_META}` : ''}`;
  // CSP as a meta so the no-JS posture survives when this page is injected as the loader
  // shell's iframe srcdoc (a srcdoc carries no HTTP CSP header, and the shell's iframe is
  // sandbox="allow-scripts"). Mirrors the direct-serve HTTP header's script-src 'none'.
  // Omitted for a standalone export: no shell injects it, and `script-src 'none'` would be
  // inherited by the inlined artifact srcdoc frames and kill their JS.
  const cspMeta = standalone
    ? ''
    : `\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; ${withAppHost(
        "img-src 'self' data:"
      )}${officialLogoOrigin(byline ?? null) ? ` ${officialLogoOrigin(byline ?? null)}` : ''}; font-src 'self' https://fonts.gstatic.com; frame-src 'self'; child-src 'self'; base-uri 'self'; form-action 'none'">`;
  const footer = standalone
    ? buildShareFooterHtml({ source: artifact.source.kind === 'reply' ? 'reply' : 'fabfile' })
    : buildShareFooterHtml({
        source: artifact.source.kind === 'reply' ? 'reply' : 'fabfile',
        reportPublicId: artifact.publicId,
        // The sign-up card below is the single CTA; don't stack the brand card on top of it.
        hideCta: signupGate,
      }) + buildExportActionsHtml(selfPath, exportFormats);

  // Sign-up prompt: shown to anonymous, non-share-link viewers of an open-public page only
  // (not standalone exports, share-link holders, or signed-in viewers - all of whom already
  // have full access, so there is nothing to invite them past). See shouldShowSignupGate.
  const gate = signupGate && !standalone ? buildSignupGateHtml({ starterCredits, returnTo: signupReturnTo }) : null;
  const gateStyles = gate?.styles ?? '';
  const gateHtml = gate?.html ?? '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">${noindexHead}${cspMeta}
${
  shareMeta
    ? `${shareMeta.metaTags}${shareMeta.alternateLink ? `\n${shareMeta.alternateLink}` : ''}`
    : `<meta property="og:title" content="${titleHtml}">
<meta property="og:description" content="${escapeHtml(SHARED_FALLBACK_TITLE)}">`
}
<title>${titleHtml}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; line-height: 1.6;
         max-width: 760px; margin: 0 auto; padding: 0 1.25rem 4rem; color: #1a1a2e; background: #eef1f6; }
  @media (prefers-color-scheme: dark) { body { color: #e6e6f0; background: #0f0f1a; } a { color: #8ab4ff; } }
  h1, h2, h3 { line-height: 1.25; }
  pre.b4m-pre, pre { background: rgba(127,127,127,.12); padding: 1rem; border-radius: 8px; overflow-x: auto; white-space: pre-wrap; word-wrap: break-word; }
  code { background: rgba(127,127,127,.15); padding: .15em .35em; border-radius: 4px; }
  img { max-width: 100%; height: auto; }
  iframe.b4m-artifact { display: block; width: 100%; height: 600px; margin: 1.5rem 0; border: 1px solid rgba(127,127,127,.3);
         border-radius: 8px; background: #fff; }
  /* Lead artifact: break out of the 760px column to full-bleed. The negative top margin
     cancels the body's 2rem top padding so the hero starts at the very top of the page. */
  iframe.b4m-artifact.b4m-hero { width: 100vw; margin: -2rem 0 2rem calc(50% - 50vw); height: 100vh; border: 0; border-radius: 0; }
  .b4m-artifact-card { display: flex; flex-direction: column; gap: .25rem; margin: 1.5rem 0; padding: 1rem 1.25rem;
         border: 1px solid rgba(127,127,127,.3); border-radius: 8px; background: rgba(127,127,127,.08); }
  .b4m-artifact-card span { font-size: .85rem; opacity: .75; }
  .b4m-footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid rgba(127,127,127,.3); font-size: .85rem; opacity: .7; }
  /* Syntax-highlighted code block (One Dark theme, always dark so no media-query needed) */
  pre.b4m-code { background:#282c34; color:#abb2bf; border-radius:10px; padding:1.25rem 1.5rem;
    overflow-x:auto; white-space:pre; font:13.5px/1.6 'JetBrains Mono','Fira Code',ui-monospace,monospace;
    tab-size:2; margin:1rem 0; border:1px solid rgba(255,255,255,.07);
    box-shadow:0 4px 24px rgba(0,0,0,.3); }
  pre.b4m-code code { background:none; padding:0; border-radius:0; }
  pre.b4m-code .token.comment,
  pre.b4m-code .token.prolog,
  pre.b4m-code .token.doctype,
  pre.b4m-code .token.cdata { color:#5c6370; font-style:italic }
  pre.b4m-code .token.keyword,
  pre.b4m-code .token.important { color:#c678dd }
  pre.b4m-code .token.string,
  pre.b4m-code .token.attr-value,
  pre.b4m-code .token.regex { color:#98c379 }
  pre.b4m-code .token.number,
  pre.b4m-code .token.boolean { color:#d19a66 }
  pre.b4m-code .token.function { color:#61afef }
  pre.b4m-code .token.class-name { color:#e5c07b }
  pre.b4m-code .token.tag { color:#e06c75 }
  pre.b4m-code .token.attr-name,
  pre.b4m-code .token.variable { color:#d19a66 }
  pre.b4m-code .token.builtin,
  pre.b4m-code .token.selector { color:#56b6c2 }
  pre.b4m-code .token.operator,
  pre.b4m-code .token.punctuation { color:#abb2bf }
  /* Page header -- exact spec from design */
  #b4m-ph { display: flex; align-items: center; justify-content: space-between;
            padding-top: 26px; padding-bottom: 20px; border-bottom: 1px solid rgba(11,21,36,.08); }
  .b4m-ph-left { display: flex; align-items: center; gap: 13px; min-width: 0; }
  .b4m-ph-icon { width: 34px; height: 34px; flex-shrink: 0; display: block; }
  .b4m-ph-title { font: 700 18px/1.2 Sora, system-ui, sans-serif; color: #0B1524; }
  .b4m-ph-sub { font: 500 12px/1.4 Manrope, sans-serif; color: #6b7787; margin-top: 3px; }
  .b4m-ph-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
  .b4m-live { font: 600 11px Manrope, sans-serif; letter-spacing: .06em; text-transform: uppercase;
              color: #0A7DC1; background: rgba(41,211,245,.14); padding: 6px 11px; border-radius: 999px; }
  #b4m-content { margin-top: 22px; }
  @media (prefers-color-scheme: dark) {
    #b4m-ph { border-color: rgba(255,255,255,.1); }
    .b4m-ph-title { color: #e6e6f0; }
    .b4m-ph-sub { color: rgba(255,255,255,.5); }
    .b4m-live { background: rgba(41,211,245,.2); color: #29D3F5; }
  }
  ${gateStyles}${byline ? `\n  .b4m-ph-by { margin-top: 8px; }\n${OFFICIAL_BYLINE_CSS}` : ''}
</style>
</head>
<body>
${
  standalone
    ? ''
    : `<header id="b4m-ph">
  <div class="b4m-ph-left">
    <img src="/images/logos/Colored_Favicon.svg" alt="" class="b4m-ph-icon">
    <div>
      <div class="b4m-ph-title">${titleHtml}</div>
      ${
        byline
          ? `<div class="b4m-ph-by">${renderOfficialByline(byline)}</div>`
          : `<div class="b4m-ph-sub">${sharedBy ? `Shared by ${escapeHtml(sharedBy)} \u00B7 ` : ''}read-only artifact</div>`
      }
    </div>
  </div>
  <div class="b4m-ph-right">
    <span class="b4m-live">Live</span>
  </div>
</header>`
}
<div id="b4m-content">
<article>${contentHtml}</article>
${footer}
</div>${gateHtml}
</body>
</html>`;
}

/**
 * Build the comment-overlay MOUNT NODE for the WRAPPER page (app origin) - config passed
 * via data-* attributes. Returns '' when commentPolicy is `none`, which is what opts an
 * artifact out: the widget script itself now ships on every non-embed wrapper (it also
 * binds "Save as PDF") and early-returns when this node is absent. escapeHtml is shared
 * from viewerSecurity.
 */
/**
 * Trusted pin-bridge script injected INTO the sandboxed bundle (the iframe srcdoc) when
 * comments are enabled. It runs on the opaque origin - it cannot read the app token - and
 * only exchanges UI messages with the parent wrapper widget:
 *   parent -> iframe : { b4m:'pinmode', on } | { b4m:'pins', pins:[{id,x,y,pending}] } | { b4m:'scrollto', y }
 *   (GEOMETRY ONLY - never comment text/author: the iframe runs untrusted author JS)
 *   iframe -> parent : { b4m:'ready' } | { b4m:'pin-dropped', x, y, text? } | { b4m:'pin-activate', id }
 * Coords are normalized 0..1 against the bundle document's scroll size. Both sides validate
 * the message source AND origin (parent <-> iframe). In Approach B the iframe is a TRUE
 * cross-origin frame, so the bridge pins its parent's origin from `document.referrer` (the
 * embedding wrapper, trimmed to origin under the default cross-origin referrer policy) and
 * uses it as the postMessage targetOrigin + an inbound `event.origin` allowlist. In the
 * same-origin srcdoc fallback (Approach A) the sandboxed doc has no referrer -> PO stays '*'
 * (target opaque origin) and the origin check is skipped, leaving the source check as before.
 * Contains no `</script>` so it can't break out of the tag.
 */
const PIN_BRIDGE_JS = String.raw`(function(){
  'use strict';
  var pinMode=false,pins=[],layer=null;
  var PO=(function(){try{return document.referrer?new URL(document.referrer).origin:'*';}catch(e){return '*';}})();
  function L(){if(!layer){layer=document.createElement('div');layer.style.cssText='position:absolute;top:0;left:0;width:0;height:0;z-index:2147482000;pointer-events:none';(document.body||document.documentElement).appendChild(layer);}return layer;}
  function W(){return Math.max(document.documentElement.scrollWidth,document.documentElement.clientWidth);}
  function H(){return Math.max(document.documentElement.scrollHeight,document.documentElement.clientHeight);}
  function post(m){try{parent.postMessage(m,PO);}catch(e){}}
  function setMode(on){pinMode=on;var c=on?'crosshair':'';document.documentElement.style.cursor=c;if(document.body){document.body.style.cursor=c;}}
  function draw(){var l=L();l.textContent='';pins.forEach(function(p){if(typeof p.x!=='number'||typeof p.y!=='number'){return;}var m=document.createElement('div');m.style.cssText='position:absolute;width:22px;height:22px;margin:-11px 0 0 -11px;border:2px solid #fff;border-radius:50% 50% 50% 0;transform:rotate(-45deg);box-shadow:0 2px 8px rgba(0,0,0,.3);cursor:pointer;pointer-events:auto;background:'+(p.pending?'#e0a800':'#3949d4');m.style.left=(p.x*W())+'px';m.style.top=(p.y*H())+'px';m.addEventListener('click',function(e){e.stopPropagation();post({b4m:'pin-activate',id:p.id});});l.appendChild(m);});}
  document.addEventListener('click',function(e){if(!pinMode){return;}e.preventDefault();e.stopPropagation();var x=e.pageX/W(),y=e.pageY/H();setMode(false);var m={b4m:'pin-dropped',x:Math.max(0,Math.min(1,x)),y:Math.max(0,Math.min(1,y))};try{var el=e.target,t=(el&&el.nodeType===1&&el!==document.body&&el!==document.documentElement?(el.innerText||el.textContent||''):'').replace(/\s+/g,' ').trim().slice(0,${ANNOTATION_ANCHOR_TEXT_MAX});if(t){m.text=t;}}catch(err){}post(m);},true);
  window.addEventListener('message',function(e){if(e.source!==window.parent){return;}if(PO!=='*'&&e.origin!==PO){return;}var d=e.data||{};if(d.b4m==='pinmode'){setMode(!!d.on);}else if(d.b4m==='pins'){pins=Array.isArray(d.pins)?d.pins:[];draw();}else if(d.b4m==='scrollto'&&typeof d.y==='number'){window.scrollTo({top:d.y*H()-window.innerHeight/2,behavior:'smooth'});}});
  window.addEventListener('resize',draw);
  post({b4m:'ready'});
})();`;

/** Inject the pin bridge as an inline <script> at the end of the bundle body (before </body>
 *  if present, else appended). Allowed by the wrapper CSP's `script-src 'unsafe-inline'`. */
function injectPinBridge(srcdoc: string): string {
  const tag = `<script>${PIN_BRIDGE_JS}</script>`;
  return /<\/body>/i.test(srcdoc) ? srcdoc.replace(/<\/body>/i, `${tag}</body>`) : srcdoc + tag;
}

function buildAnnotateOverlayHtml(artifact: PublishedArtifactLean): string {
  if (!artifact.commentPolicy || artifact.commentPolicy === 'none') return '';
  const publicId = escapeHtml(artifact.publicId);
  const policy = escapeHtml(artifact.commentPolicy);
  const title = escapeHtml(artifact.title || '');
  return (
    `<div id="b4m-annotate-root" data-public-id="${publicId}" ` +
    `data-comment-policy="${policy}" data-title="${title}"></div>`
  );
}

export const config = {
  api: {
    externalResolver: true,
    responseLimit: '15mb',
  },
};

export default handler;
