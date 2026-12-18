import { transformSync } from 'esbuild';
import {
  INCIDENT_ID_RE,
  PRODUCT_SLUG_RE,
  QA_SEGMENT_RE,
  QA_STATUS_SEARCH_KEYS,
  statusPathTarget,
} from '../b4m-core/common/src/status/statusPaths';

// Checked against the minified router request function; see docs/ja4-forwarding.md for its size.
const CLOUDFRONT_FUNCTION_MAX_BYTES = 10_240;
const SURROGATE = /\\u\{?0*d[89a-f][0-9a-f]{2}\}?|[\uD800-\uDFFF]/i;

export function pinUrlOriginHost(code: string): string {
  const urlOrigin =
    /function setUrlOrigin\(urlHost,\s*override\)\s*\{\s*setForwardedHost\(\);\s*const origin\s*=\s*\{\s*domainName:\s*urlHost,/g;
  if ([...code.matchAll(urlOrigin)].length !== 1) {
    throw new Error('SST URL origin helper changed; review Host forwarding before deploying the router');
  }
  // Forwarding viewer headers must not send the app hostname to a Lambda function URL.
  return code.replace(urlOrigin, '$&\n    hostHeader: urlHost,');
}

export function prepareRouterRequestFunction(code: string): string {
  return minifyRouterFunction(pinUrlOriginHost(code));
}

const CLOUDFRONT_IMPORT = /^\s*import\s+cf\s+from\s*["']cloudfront["'];?\s*/;

export function minifyRouterFunction(code: string): string {
  // As a module, esbuild could rename the top-level `handler` CloudFront calls by name. Minify the body
  // as a script instead (top-level names and the free global `cf` are kept), then put the import back.
  const imports = code.match(/\bimport\s[^;]*["']cloudfront["']/g) ?? [];
  const leading = code.match(CLOUDFRONT_IMPORT);
  if (imports.length > 1 || (imports.length === 1 && !leading)) {
    throw new Error('Router CloudFront function must have at most one cloudfront import, and it must lead');
  }
  const body = leading ? code.slice(leading[0].length) : code;
  const minified =
    (leading ? 'import cf from"cloudfront";' : '') +
    transformSync(body, {
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: true,
      legalComments: 'none',
      // Match SST's compiler target so minification cannot introduce unsupported edge syntax.
      target: 'es2018',
    }).code;
  if (/\bfunction handler\(/.test(body) && !/\bfunction handler\(/.test(minified)) {
    throw new Error('Router CloudFront function lost its handler entry point during minification');
  }
  // CloudFront's runtime compiles regex literals with PCRE, which refuses surrogate code points, and a
  // rejected literal fails the whole function on every request. Node accepts them, so tests cannot catch it.
  if (SURROGATE.test(minified)) {
    throw new Error('Router CloudFront function contains a UTF-16 surrogate, which the CloudFront runtime rejects');
  }
  const size = Buffer.byteLength(minified, 'utf8');
  if (size > CLOUDFRONT_FUNCTION_MAX_BYTES) {
    throw new Error(`Router CloudFront function is ${size} bytes; maximum is ${CLOUDFRONT_FUNCTION_MAX_BYTES}`);
  }
  return minified;
}

// The free names statusPathTarget reads, declared ahead of its source in the edge copy.
const STATUS_PATH_DECLARATIONS = `var QA_KEYS = ${JSON.stringify(QA_STATUS_SEARCH_KEYS)}, INCIDENT_ID_RE = ${INCIDENT_ID_RE.toString()}, PRODUCT_SLUG_RE = ${PRODUCT_SLUG_RE.toString()}, QA_SEGMENT_RE = ${QA_SEGMENT_RE.toString()};`;

// One case per branch of statusPathTarget.
const STATUS_PATH_SELF_CHECK: [string, string[]][] = [
  ['/status', []],
  ['/status/', ['range']],
  ['/status', ['foo']],
  ['/status/history', []],
  ['/status/incidents/k3v9q2m7xa', []],
  ['/status/incidents/abc', []],
  ['/status/products/core-api', []],
  ['/status/products/A', []],
  ['/status/runs/r1', []],
  ['/status/tests/a%20b', []],
  ['/status/runs/%2e%2e', []],
  ['/status/runs', []],
  ['/status/runs/a/b', []],
  ['/status/nope', []],
];

// Runs the serialized copy as the edge will, inside whatever bundle loaded this config, so a bundler
// rename or a new free name fails the deploy instead of the edge function.
export function assertStatusPathTargetSerializes(source: string): void {
  let edgeCopy: typeof statusPathTarget;
  try {
    edgeCopy = new Function(`"use strict"; ${STATUS_PATH_DECLARATIONS} return (${source});`)();
  } catch (error) {
    throw new Error(`statusPathTarget cannot be serialized for the edge status redirect: ${String(error)}`);
  }
  for (const [uri, keys] of STATUS_PATH_SELF_CHECK) {
    let actual: unknown;
    try {
      actual = edgeCopy(uri, keys);
    } catch (error) {
      throw new Error(`statusPathTarget cannot be serialized for the edge status redirect: ${String(error)}`);
    }
    if (JSON.stringify(actual) !== JSON.stringify(statusPathTarget(uri, keys))) {
      throw new Error(`Serialized statusPathTarget disagrees with the source on ${uri}`);
    }
  }
}

/**
 * Viewer-request redirect for retired in-app status URLs, on the app host only: QA deep links go to
 * /admin/qa (301, no-store), status page paths to the hosted status site (302). With no status site
 * URL only the QA redirects are emitted. Rules come from statusPathTarget, serialized.
 */
export function statusRedirectInjection(statusPageUrl: string, appHost: string): string {
  if (!appHost) return '';
  const host = appHost.toLowerCase();
  const origin = statusPageUrl ? new URL(statusPageUrl).origin : '';
  if (origin && new URL(origin).host === host) {
    throw new Error('STATUS_PAGE_URL must not be the app host; the status redirect would loop');
  }
  const source = statusPathTarget.toString();
  assertStatusPathTargetSerializes(source);
  const statusBranch = origin
    ? `if (__st.kind === "status") return { statusCode: 302, statusDescription: "Found", headers: { location: { value: ${JSON.stringify(origin)} + __st.path }, "cache-control": { value: "no-store" } } };`
    : '';
  // As in apps/client/app/router.tsx, a run or test deep link keeps its whole query and the /admin/qa
  // fallback keeps only the QA keys (the app's bare /status/runs and /status/tests drop even those).
  // Keys and values may arrive encoded or decoded; encode only what is unsafe in a query and leave '%'
  // alone so both shapes round-trip. Any throw (a lone surrogate) falls through to the app. no-store
  // keeps browsers from pinning the 301 if these rules change.
  return `
  var __sr = event.request, __su = __sr.uri;
  if ((__sr.method === "GET" || __sr.method === "HEAD") && __sr.headers.host && __sr.headers.host.value.toLowerCase() === ${JSON.stringify(host)} && (__su === "/status" || __su.indexOf("/status/") === 0)) {
    try {
      ${STATUS_PATH_DECLARATIONS}
      var __sq = __sr.querystring || {}, __st = (${source})(__su, Object.keys(__sq));
      if (__st.kind === "qa") {
        var __enc = function (s) { return s.replace(/[^A-Za-z0-9\\-._~!$'()*+,;:@\\/?%]+/g, encodeURIComponent); };
        var __qs = [];
        Object.keys(__sq).forEach(function (k) {
          if (__st.path === "/admin/qa" && QA_KEYS.indexOf(k) === -1) return;
          var e = __sq[k], vs = e.multiValue ? e.multiValue : [e];
          vs.forEach(function (v) { __qs.push(__enc(k) + (v.value ? "=" + __enc(v.value) : "")); });
        });
        return { statusCode: 301, statusDescription: "Moved Permanently", headers: { location: { value: __st.path + (__qs.length ? "?" + __qs.join("&") : "") }, "cache-control": { value: "no-store" } } };
      }
      ${statusBranch}
    } catch (e) {}
  }
`;
}

export const NOINDEX_HEADER_VALUE = 'noindex, nofollow';

// CloudFront skips viewer-response functions for origin errors and viewer-request responses.
// Empty on production so its generated function stays byte-identical.
export function noindexResponseInjection(stage: string): string {
  if (stage === 'production') return '';
  return `
  event.response.headers["x-robots-tag"] = { value: "${NOINDEX_HEADER_VALUE}" };
`;
}

// Public CDN path prefixes that serve user-uploaded or user-influenced files from S3.
// The list must mirror resolveProxyTarget in appFileProxy.ts (the allowlist of prefixes
// routed through CloudFront) - i.e. the router.routeBucket(...) registrations in
// infra/buckets.ts PLUS the tavern overlay's /tavern-sounds + /tavern-icons routes
// (contributed via contributeTavernInfra, sst.config.ts).
// KEEP IN SYNC with both; packages/scripts/src/checkUserFileCdnPrefixes.test.ts is the guard.
// Bare prefixes: router.ts bakes routePrefix in per stage.
export const userFileCdnPrefixes = [
  '/proxied-images/',
  '/admin-logos/',
  '/profile-photos/',
  '/org-files/',
  '/tavern-sounds/',
  '/tavern-icons/',
  '/app-config/',
  '/email-assets/',
];

// Same inert-document CSP the self-host proxy sets (apps/client/pages/api/app-files/serve/
// [...key].ts). KEEP THE TWO IN SYNC - both serve these prefixes same-origin with the app.
// allow-downloads keeps legitimate downloads of non-executable generated files (PDF, xlsx)
// working; it grants no script/form/same-origin/popup capability, so the inertness the
// backstop exists for is unchanged.
export const USER_FILE_CSP = "default-src 'none'; sandbox allow-downloads";
// Request header stamped in the viewer-REQUEST function to mark a user-file request; read
// back in the viewer-response function. Any inbound value is cleared before the prefix check
// so the marker stays function-owned, not client-settable.
export const USER_FILE_MARKER_HEADER = 'x-b4m-user-file';

// Applied ONLY to user-file responses so the SPA (default behavior) and the ALB API routes
// (/api/ai/v1/completions, ...) are left untouched. `prefixes` are the literal URIs the
// viewer requests on the stage (routePrefix already applied).
export function userFileCspInjection(prefixes: string[]): string {
  return `
  var __cspHit = event.request.headers["${USER_FILE_MARKER_HEADER}"] !== undefined;
  if (!__cspHit) {
    var __cspUri = event.request.uri;
    var __cspPrefixes = ${JSON.stringify(prefixes)};
    for (var __cspI = 0; __cspI < __cspPrefixes.length; __cspI++) {
      if (__cspUri.indexOf(__cspPrefixes[__cspI]) === 0) { __cspHit = true; break; }
    }
  }
  if (__cspHit) {
    event.response.headers["content-security-policy"] = { value: "${USER_FILE_CSP}" };
    event.response.headers["x-content-type-options"] = { value: "nosniff" };
  }
`;
}

// The same wrapper SST's Router puts around `edge.viewerResponse.injection` (cloudfront-js-2.0).
export function responseFunctionCode(injection: string): string {
  return `
import cf from "cloudfront";
async function handler(event) {
  ${injection}
  return event.response;
}`;
}

// Code of the one viewer-response function every preview stage in an account shares instead of
// creating its own (CloudFront caps functions per account). It must equal what a preview's own
// function would hold: the CSP backstop with bare prefixes (routePrefix is '' on deployed stages)
// plus noindex, which is the same on every non-production stage. The function itself is owned by
// OpenTofu in the infrastructure repo, which vendors this output; regenerate it whenever this changes.
export function sharedPreviewResponseFunctionCode(): string {
  return responseFunctionCode(userFileCspInjection(userFileCdnPrefixes) + noindexResponseInjection('preview'));
}
