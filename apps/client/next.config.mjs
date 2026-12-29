// @ts-check

import { globSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRemoteImagePatterns } from './config/remoteImagePatterns.mjs';
import { listTranspilePackages } from './scripts/premium-packages.mjs';

// Service Worker (Serwist):
// - Using @serwist/turbopack with route handler at app/serwist/[path]/route.ts
// - SerwistProvider wraps the app in layout.tsx

// Pin monorepo root for both Turbopack and output file tracing (must match)
// fileURLToPath, not URL.pathname: the latter stays percent-encoded (a space becomes %20).
const monorepoRoot = fileURLToPath(new URL('../../', import.meta.url));

// Self-host build only (open-core #9313): alias `sst` → the env-backed
// `@bike4mind/resource` shim, so the app resolves config from plain env vars
// instead of the SST/AWS runtime. `Resource` is the only symbol the code
// imports from `sst`, so aliasing the whole module is safe. Gated on
// B4M_SELF_HOST so the normal SST build (staging/prod) is completely unaffected.
/**
 * The two help content roots, as outputFileTracingIncludes globs. Kept as one value because both
 * consuming routes need both roots and they must not drift. See the comment at the include site.
 */
const HELP_CONTENT_ROOTS = ['./public/help-content/**/*', './app/generated/help-content-admin/**/*'];

/**
 * The generated help search artifacts, as outputFileTracingIncludes entries. Kept apart from
 * HELP_CONTENT_ROOTS because the routes need different subsets: /api/help serves the index, and
 * only /api/help/chat retrieves against the vectors. See the comment at the include site.
 */
const HELP_INDEX = './app/generated/help-index.json';
const HELP_EMBEDDINGS = ['./app/generated/help-embeddings.json', './app/generated/help-embeddings.bin'];

const selfHostResolveAlias = process.env.B4M_SELF_HOST === 'true' ? { sst: '@bike4mind/resource' } : {};

// The same list as app/(spa)/isStaticAssetPath.ts: a missing asset-shaped path must stay a 404
// rather than get the app shell. server/__tests__/appShellFallbackRouting.test.ts fails if they differ.
export const STATIC_ASSET_EXTENSIONS =
  'js|mjs|cjs|wasm|json|css|map|jpe?g|png|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot';

// OpenNext matches rewrite sources case-sensitively and `next start` case-insensitively, so every
// letter is spelled as a two-case class to mean the same under both (`.PNG` is an asset either way).
// Only for letters outside escapes: the pattern below has none.
const anyCase = pattern => pattern.replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`);

// Serves every client route the one prebuilt `/` page. A fallback rewrite runs only after every page,
// route handler, public file, afterFiles rewrite and dynamic route has failed to match, so none of
// those needs listing here. The QA test pages take arbitrary keys that can look like file names.
const APP_SHELL_FALLBACK_REWRITE = {
  source: `/:path(${anyCase(`(?!_next/)(?:(?:admin/qa/tests|status/tests)/.*|(?!.*\\.(?:${STATIC_ASSET_EXTENSIONS})$).+)`)})`,
  destination: '/',
};

/** @type {import("next").NextConfig} */
// isolated-vm is a native addon loaded through `createRequire(...)` inside
// @bike4mind/agents, which keeps it out of every Lambda that never touches the
// REPL - and also hides it from static file tracing. Routes that DO construct a
// sandbox have to name the prebuild themselves. One constant so the three
// entries below cannot drift apart.
//
// Resolved, not hardcoded. The literal this replaces spelled out pnpm's store
// layout (`node_modules/.pnpm/isolated-vm@*/...`), so a change to `node-linker`
// - or a self-host build on npm/yarn - silently stopped matching, and the
// symptom is a feature that ships dead rather than a build error. `isolated-vm`
// is also a direct dependency of this package now: the requiring module ends up
// under `.next/server/`, so the bare specifier has to resolve from the app
// itself rather than only from `b4m-core/agents`.
//
// Narrowed to the linux glibc prebuilds because that is every deploy target
// (Lambda on AL2023; the self-host image on node:24-slim). `**/*.node` also
// dragged darwin-arm64, win32-x64 and the musl variants along - ~12 MB of
// binaries where ~4 MB is reachable - into the Next server function, the one
// artifact whose cold-start parse cost `infra/web.ts` already raises memory for.
const ISOLATED_VM_PREBUILDS = (() => {
  const pkgDir = path.dirname(createRequire(import.meta.url).resolve('isolated-vm'));
  const pattern = path.posix.join(
    path
      .relative(import.meta.dirname, pkgDir)
      .split(path.sep)
      .join('/'),
    'prebuilds/linux-*/isolated-vm.abi*.glibc.node'
  );
  // Fail the build rather than the request. Getting this wrong disables every
  // code_execute surface at runtime (they fail closed), which is silent here.
  if (globSync(pattern, { cwd: import.meta.dirname }).length === 0) {
    throw new Error(
      `next.config.mjs: no isolated-vm linux prebuild matched "${pattern}". The REPL sandbox would ship ` +
        `without its native binary and every code_execute surface would refuse to run. Check that ` +
        `isolated-vm is installed and still ships prebuilds/linux-*/isolated-vm.abi*.glibc.node.`
    );
  }
  return pattern;
})();

const nextConfig = {
  // Self-host build only (open-core #9313): emit a standalone server bundle for
  // the Docker image. The normal SST/OpenNext build manages its own output, so
  // this is gated on B4M_SELF_HOST to leave staging/prod untouched.
  // Also inline B4M_SELF_HOST into the client bundle so shared code (e.g. the
  // settingsMap defaults in @bike4mind/common) can resolve self-host-aware
  // defaults in the browser, not just on the server.
  ...(process.env.B4M_SELF_HOST === 'true' ? { output: 'standalone', env: { B4M_SELF_HOST: 'true' } } : {}),

  // Disable production source maps to reduce bundle size by 20-30%
  // Can be enabled temporarily for debugging with ENABLE_SOURCE_MAPS=true
  productionBrowserSourceMaps: process.env.ENABLE_SOURCE_MAPS === 'true',

  // The Deploy job's `Run Tests` step already runs `pnpm turbo:typecheck` —
  // letting Next re-run tsc inside `next build` is the OOM trigger documented
  // at https://nextjs.org/docs/app/guides/memory-usage#disable-static-analysis
  typescript: {
    ignoreBuildErrors: true,
  },

  // Must match turbopack.root — SST/OpenNext may also inject this value
  outputFileTracingRoot: monorepoRoot,

  // outputFileTracingIncludes carries three unrelated concerns, and most of what it declares fails
  // silently when lost - only the public content root and help-index.json are caught, by the
  // container build's check-standalone-tree.mjs. Resolve any conflict here as a UNION of the three
  // groups below; taking one side alone is a green build that is broken at runtime. One route key
  // spans groups: '/api/help/chat' deliberately carries the content roots AND both search
  // artifacts, so a conflict on THAT line has to keep both groups' entries, not just one side's.
  //
  // Sandbox routes: every route that can construct a REPL sandbox. Missing one does not open a
  // hole - the caller fails closed, rlm-answer with a 503 and a wake by dropping code_execute -
  // but it does silently disable the feature there.
  //
  // The deep-agent wake ALSO runs off deepAgentWakeQueue, which SST bundles rather than Next;
  // that one is handled in infra/queues.ts. A new sandbox caller needs an entry in whichever
  // bundler owns it.
  //
  // Help content roots: declared rather than traced. The two server readers
  // (pages/api/help/content.ts and server/help/retrieval.ts) build their read paths with template
  // literals and keep the roots out of every path.* call, because the file tracer partially
  // evaluates a path.resolve() whose base it cannot determine statically - a root chosen from a
  // runtime array is exactly that - then gives up and globs the whole app directory into the
  // bundle. That measured 47 MB of source, public/, e2e specs and tsconfig.tsbuildinfo against
  // Lambda's hard 250 MB ceiling. Opaque paths mean nothing traces these files, so they MUST be
  // declared here: the two halves are a pair. Dropping the declaration 404s every admin article
  // silently, and takes the public root with it - that half fails the container build's
  // check-standalone-tree.mjs, but nothing catches it before then, and server/help/retrieval.ts
  // reads the public root per request for EVERY user, not just admins. Reintroducing a
  // path.resolve against a dynamic root silently re-adds the 47 MB. See server/help/contentPath.ts.
  //
  // Help search artifacts: declared for the opposite reason to the roots above. Their read sites
  // (pages/api/help/index.ts and server/help/retrieval.ts) build a path.join(process.cwd(),
  // '<literal>'), a shape the tracer CAN fold to a concrete file, so both artifacts have been
  // reaching the standalone tree on their own - off a tracer implementation detail with no config
  // contract behind it. These entries make that a declaration. Under Turbopack the tracer is
  // Turbopack's own rather than nft, whose collect-build-traces is gated off - and since that
  // module is also the only JS-side reader of this key, the includes here are live only because
  // Turbopack applies them natively, as it does the excludes below; see the note on them.
  // help-embeddings.json/.bin exist only when an embedding key was present at build time (see
  // .gitignore), and an include matching no file is a silent no-op, so declaring it costs a
  // keyless build nothing.
  outputFileTracingIncludes: {
    '/api/data-lakes/rlm-answer': [ISOLATED_VM_PREBUILDS],
    '/api/deep-agent/spin': [ISOLATED_VM_PREBUILDS],
    '/api/agents/[id]/missions': [ISOLATED_VM_PREBUILDS],
    '/api/help': [HELP_INDEX],
    '/api/help/content': HELP_CONTENT_ROOTS,
    '/api/help/chat': [...HELP_CONTENT_ROOTS, HELP_INDEX, ...HELP_EMBEDDINGS],
  },

  // Turbopack applies these while it traces each route: the key is matched against the route and
  // the globs resolve against this package. The '**/*' entry is not what keeps test sources out of
  // the output (a swept build with it set still copied 545 *.test.ts into the standalone tree);
  // the working guards for that are the postbuild prune and
  // apps/client/scripts/check-standalone-tree.mjs.
  // Deliberately NOT public/**: server/help/retrieval.ts reads public/help-content per request.
  outputFileTracingExcludes: {
    // Compiled test routes are deleted after the build by scripts/pruneTestRoutes.mjs, so their
    // traces only feed the standalone copy, and they are about half of all traced entries. Every
    // route this key matches is one that prune removes.
    '**/__tests__/**': ['../../**'],
    // The ffmpeg binary belongs to the generation-job worker only; never ship it in the Next server.
    '**/*': ['e2e/**', '**/*.test.ts?(x)', '**/ffmpeg-static/**', '**/node_modules/.pnpm/ffmpeg-static*/**'],
  },

  transpilePackages: [
    ...new Set([
      'react-syntax-highlighter',
      '@icons-pack/react-simple-icons',
      'pdfjs-dist',
      // Source-only TS workspace package (exports point at src/*.ts). Without this the pages router
      // externalizes it and Node require()s raw .ts at route load.
      '@bike4mind/server-utils',
      // Source-only React package (exports point at src/*.ts and .tsx); the app bundles it.
      '@bike4mind/status-ui',
      // ESM-only packages that need transpilation for API routes. An entry here can be retired
      // once check-api-routes-cjs-require.mjs reports the built route still loads without it; that
      // probe runs on the built standalone tree and is what proves the bundler inlined it.
      // sanitize-html require()s ESM-only htmlparser2. This entry bundles the pair; the
      // dual-published-htmlparser2 override in root package.json is the backstop. Dropping this
      // entry alone still loads (the override covers it); dropping both makes the two importing
      // routes (/api/feedback and /api/admin/email/whats-new-content) 500 with ERR_REQUIRE_ESM at
      // module load, which check-api-routes-cjs-require.mjs reproduces against the built standalone
      // tree, naming both.
      'sanitize-html',
      // All D3 packages
      'd3-shape',
      'd3-scale',
      'd3-scale-chromatic',
      'd3-delaunay',
      'd3-interpolate',
      'd3-color',
      'd3-format',
      'd3-time',
      'd3-time-format',
      'd3-array',
      'd3-collection',
      'd3-dispatch',
      'd3-drag',
      'd3-ease',
      'd3-force',
      'd3-hierarchy',
      'd3-path',
      'd3-polygon',
      'd3-quadtree',
      'd3-random',
      'd3-selection',
      'd3-timer',
      'd3-transition',
      'd3-zoom',

      // Premium overlay packages - source packages transpiled by the Next.js bundler. Overlays that
      // set b4mContributions.nextTranspile in their package.json are appended below.
      '@bike4mind/premium-libreoncology',
      '@bike4mind/premium-overwatch',
      // interactive-meetings: its /meetings route is a client component and it spawns a solver-race web worker via
      // new Worker(new URL(...)), both of which must run through the Next.js loaders for the
      // bundler to emit the worker chunk.
      '@bike4mind/premium-interactive-meetings',
      ...listTranspilePackages(monorepoRoot),
    ]),
  ],

  serverExternalPackages: [
    '@aws-sdk/client-bedrock-runtime',
    // Native addon (.node binary). Bundling it would emit a JS loader with no
    // binary beside it, so the REPL sandbox would fail to construct at runtime
    // and every code_execute surface would refuse to run (they fail closed).
    // Left external so file tracing ships the prebuild next to the handler.
    'isolated-vm',
    '@aws-sdk/client-s3',
    '@aws-sdk/client-transcribe',
    '@aws-sdk/credential-provider-node',
    '@opensearch-project/opensearch',
    // Pinned external so it stays a traced package that scripts/pruneServerTrace.mjs can drop from
    // the hosted server function; a bundled copy would sit in a server chunk nothing can prune.
    '@babel/standalone',
    // @serwist/turbopack builds the service worker with esbuild-wasm. In production that happens
    // during `next build`: the route is force-static, so it is prerendered and the handler never
    // runs in the Lambda. Under `next dev` the handler does run, on the first request for
    // /serwist/sw.js, and caches the result for the life of the dev server. External because
    // Turbopack cannot parse the package's binaries.
    //
    // Native `esbuild` is deliberately absent. Upstream picks between `import('esbuild')` and
    // `import('esbuild-wasm')` at runtime, but which branch RUNS and which specifier is IMPORTED
    // are different questions and only the second decides what ships: the static reference alone
    // dragged @esbuild/<platform>'s 10.9 MB native binary into the server function. Neither a
    // trace exclusion (an external declaration tells the packager to ship the module, so there is
    // no traced dependency left to prune) nor a Turbopack resolveAlias (externals are resolved
    // past it) removes that - both were measured. patches/@serwist__turbopack@9.5.3.patch deletes
    // the native branch instead, which is why this list no longer needs an `esbuild` entry.
    'esbuild-wasm',
  ],

  pageExtensions: ['ts', 'tsx', 'js', 'jsx'],
  images: {
    remotePatterns: buildRemoteImagePatterns(process.env),
    maximumRedirects: 0,
  },
  // Turbopack is the default in Next.js 16
  turbopack: {
    // Pin workspace root to lumina5/ so Turbopack doesn't walk up to ~/Desktop/
    root: monorepoRoot,
    // Stub Node.js modules for browser builds (e.g., HiGHS WASM loader uses require('fs'))
    resolveAlias: {
      ...selfHostResolveAlias,
      canvas: { browser: './empty-module.js' },
      fs: { browser: './empty-module.js' },
      path: { browser: './empty-module.js' },
      net: { browser: './empty-module.js' },
      tls: { browser: './empty-module.js' },
      child_process: { browser: './empty-module.js' },
    },
  },

  async rewrites() {
    return {
      beforeFiles: [],
      // Checked after pages and public files, before dynamic routes.
      afterFiles: [
        // OIDC discovery endpoints — required for Cognito OIDC IdP and other relying parties
        {
          source: '/.well-known/openid-configuration',
          destination: '/api/oauth/openid-configuration',
        },
        {
          source: '/.well-known/jwks.json',
          destination: '/api/oauth/jwks',
        },
        // MCP connector sign-in: RFC 8414 authorization-server and RFC 9728 protected-resource metadata
        {
          source: '/.well-known/oauth-authorization-server',
          destination: '/api/oauth/authorization-server',
        },
        {
          source: '/.well-known/oauth-protected-resource/mcp',
          destination: '/api/oauth/protected-resource',
        },
        // Digital Asset Links: verifies the Android app's https sign-in redirect as an App Link
        {
          source: '/.well-known/assetlinks.json',
          destination: '/api/well-known/assetlinks',
        },
        // Apple app site association: lets the iOS app use its https sign-in callback and universal links
        {
          source: '/.well-known/apple-app-site-association',
          destination: '/api/well-known/apple-app-site-association',
        },
        // Client ID Metadata Document for custom MCP connector sign-in
        {
          source: '/.well-known/oauth-client/mcp-client.json',
          destination: '/api/mcp-connections/oauth/client-metadata',
        },
        // Published-artifact public viewer. Pretty `/p/*` URLs are served by the
        // gated serve handler (auth-bypass + per-request visibility check + CSP).
        // Routing to /api keeps it out of the SPA and out of proxy.ts's global CSP
        // so the handler sets its own per-response CSP.
        {
          source: '/p/:path*',
          destination: '/api/publish/serve/:path*',
        },
        // An organization's public feed of official posts (page, older pages, RSS). `+`, not `*`: a bare
        // /o is nothing.
        { source: '/o/:path+', destination: '/api/publish/feed/:path+' },
        // Root path because robots.txt disallows /api/.
        { source: '/sitemap-published.xml', destination: '/api/publish/sitemap' },
        // Approach B (#9383): per-artifact isolated-origin bundle content. Served by the
        // SAME handler but only on `{publicId}.usercontent.app.<domain>`; the distinct `/uc`
        // path (vs `/p`) keeps the app-origin wrapper and the isolated bundle from colliding
        // in a CDN cache that doesn't key on Host. `__uc=1` flags the handler into isolated mode.
        {
          source: '/uc/:path*',
          destination: '/api/publish/serve/:path*?__uc=1',
        },
        // No-sign-in share links: `/a/<shareToken>[/asset]` resolve to the same serve
        // handler by capability token. `:path*` so bundle asset sub-paths route through
        // too. Served same-origin, sandboxed, always noindex/no-store (see the handler).
        {
          source: '/a/:path*',
          destination: '/api/publish/serve/a/:path*',
        },
        // Public embeddable chat widget. Pretty `/embed/*` URLs (the iframe src on
        // customer sites) are served by the unauth embed serve handler, which sets
        // its own per-response CSP with frame-ancestors derived from the embed
        // key's allowedOrigins. Routing to /api keeps it out of the SPA and out of
        // proxy.ts's global CSP so the handler's own headers win.
        {
          source: '/embed/:path*',
          destination: '/api/embed/serve',
        },
        // Browser composer send: same-origin passthrough to the ChatCompletion turns route for local
        // dev and self-host. Hosted never reaches it (CloudFront serves /api/v1/turns before the app).
        {
          source: '/api/v1/turns',
          destination: '/api/turns-proxy',
        },
        // Share links: sets the referral cookie and redirects to signup (apps/client/server/referrals/shareLink.ts).
        {
          source: '/r/:code',
          destination: '/api/referrals/visit/:code',
        },
        // Public web version of a sent email campaign; the handler sets its own CSP and noindex.
        {
          source: '/email/view/:token',
          destination: '/api/email/view/:token',
        },
        // Hosted MCP server (pages/api/mcp/index.ts), at the bare path MCP clients are given.
        {
          source: '/mcp',
          destination: '/api/mcp',
        },
      ],
      fallback: [APP_SHELL_FALLBACK_REWRITE],
    };
  },
  poweredByHeader: false,
  // This is to hide the Next.js dev indicator floating element, which tends to overlay on top of the buttons in our app
  devIndicators: false,
  experimental: {
    // This is to optimize the package imports for the app
    optimizePackageImports: [
      '@bike4mind/common',
      '@bike4mind/mcp',
      '@bike4mind/services',
      '@bike4mind/utils',
      '@icons-pack/react-simple-icons',
    ],
    // Skip server source map generation to reduce build memory pressure on CI.
    // Recommended in the Next.js memory-usage guide for large projects.
    serverSourceMaps: false,
    // Next 16.4 defaults this on. CI and self-host image builds start from an empty .next and
    // discard it, so the cache is never read back, and persisting it at shutdown, which
    // `next build` awaits after printing the route table, intermittently never finished in the
    // Self-host image workflow (it timed out with the route table as its last output). Local
    // builds keep the cache, where the next build does read it.
    ...(process.env.CI === 'true' || process.env.B4M_SELF_HOST === 'true'
      ? { turbopackFileSystemCacheForBuild: false }
      : {}),
  },
};

export default nextConfig;
