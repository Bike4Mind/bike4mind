import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match';
import { isDynamicRoute } from 'next/dist/shared/lib/router/utils/is-dynamic';
import { getRouteMatcher } from 'next/dist/shared/lib/router/utils/route-matcher';
import { getRouteRegex } from 'next/dist/shared/lib/router/utils/route-regex';
import { getSortedRoutes } from 'next/dist/shared/lib/router/utils/sorted-routes';
import { buildCustomRoute } from 'next/dist/lib/build-custom-route';
import nextConfig, { STATIC_ASSET_EXTENSIONS } from '../../next.config.mjs';
import { isStaticAssetPath, STATIC_ASSET_EXTENSION_RE } from '../../app/(spa)/isStaticAssetPath';

// Every client route is served the one prebuilt `/` page through the next.config.mjs fallback
// rewrite. This models Next.js's resolution order (public files and static routes, afterFiles
// rewrites, dynamic routes, then fallback) against the real route files, public files and rewrites,
// and pins which paths get the shell. Lives outside pages/ for the same reason as
// apiCatchAllRouting.test.ts.

const CLIENT_ROOT = path.resolve(__dirname, '../..');
const APP_SHELL = 'app shell';
const NOT_FOUND = '404';

// Next.js's own rewrite matching options (caseSensitiveRoutes is off).
const matchSource = (source: string) =>
  getPathMatch(source, { strict: true, removeUnnamedParams: true, sensitive: false });

function walkFiles(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walkFiles(path.join(dir, entry.name), `${prefix}/${entry.name}`) : [`${prefix}/${entry.name}`]
  );
}

const isRouteGroup = (segment: string) => segment.startsWith('(') && segment.endsWith(')');

function appRoutes(): string[] {
  const routes = walkFiles(path.join(CLIENT_ROOT, 'app'))
    .filter(file => /\/(page\.tsx|route\.ts)$/.test(file))
    .map(file => {
      const segments = file
        .split('/')
        .slice(1, -1)
        .filter(segment => !isRouteGroup(segment));
      return `/${segments.join('/')}`;
    });
  // Metadata routes (app/robots.ts, app/sitemap.ts, app/manifest.json).
  return [...routes, '/robots.txt', '/sitemap.xml', '/manifest.json'];
}

function apiRoutes(): string[] {
  return walkFiles(path.join(CLIENT_ROOT, 'pages/api'), '/api')
    .filter(file => /\.(ts|tsx|js|jsx)$/.test(file) && !/\.(test|spec)\./.test(file) && !file.includes('/__tests__/'))
    .map(file => file.replace(/\.(ts|tsx|js|jsx)$/, '').replace(/\/index$/, '') || '/api');
}

const publicFiles = new Set(walkFiles(path.join(CLIENT_ROOT, 'public')));
const routes = [...appRoutes(), ...apiRoutes()];
const staticRoutes = new Set(routes.filter(route => !isDynamicRoute(route)));
const dynamicMatchers = getSortedRoutes(routes.filter(route => isDynamicRoute(route))).map(route => ({
  route,
  match: getRouteMatcher(getRouteRegex(route)),
}));

const rewrites = await nextConfig.rewrites();
if (Array.isArray(rewrites)) throw new Error('next.config.mjs rewrites must use the object form with a fallback');
const afterFilesMatchers = rewrites.afterFiles.map(({ source }) => ({ source, match: matchSource(source) }));
// `next start` (and self-host) match a rewrite case-insensitively; OpenNext tests the routes-manifest
// regex with no flags. Every fallback decision below must come out the same under both.
const fallbackMatchers = rewrites.fallback.map(rewrite => {
  const nextStartMatch = matchSource(rewrite.source);
  const openNextRegex = new RegExp(buildCustomRoute('rewrite', rewrite).regex);
  return {
    destination: rewrite.destination,
    match: (pathname: string) => {
      const matched = nextStartMatch(pathname) !== false;
      if (matched !== openNextRegex.test(pathname)) {
        throw new Error(`fallback matches ${pathname} differently under next start and OpenNext`);
      }
      return matched;
    },
  };
});

// Next.js order: public files and static routes, afterFiles rewrites, dynamic routes, then fallback.
function resolve(pathname: string): string {
  if (publicFiles.has(pathname)) return `public ${pathname}`;
  if (staticRoutes.has(pathname)) return `route ${pathname}`;
  const rewrite = afterFilesMatchers.find(({ match }) => match(pathname));
  if (rewrite) return `rewrite ${rewrite.source}`;
  const dynamic = dynamicMatchers.find(({ match }) => match(pathname));
  if (dynamic) return `route ${dynamic.route}`;
  const fallback = fallbackMatchers.find(({ match }) => match(pathname));
  if (fallback) return fallback.destination === '/' ? APP_SHELL : `fallback ${fallback.destination}`;
  return NOT_FOUND;
}

describe('app shell fallback rewrite', () => {
  it('has one fallback, to the prebuilt `/` page', () => {
    expect(rewrites.fallback.map(({ destination }) => destination)).toEqual(['/']);
    expect(staticRoutes.has('/')).toBe(true);
  });

  it.each([
    '/notebooks/abc',
    '/auth/success',
    '/settings',
    '/chat',
    '/status',
    '/admin/users',
    '/v1.2/foo',
    // Client routes whose key segment can look like a file name.
    '/admin/qa/tests/notebook.spec.js',
    '/status/tests/notebook.spec.js',
  ])('serves the app shell for the client route %s', pathname => {
    expect(resolve(pathname)).toBe(APP_SHELL);
  });

  it.each([
    ['/', 'route /'],
    ['/api/does-not-exist', 'route /api/[...unmatchedApiPath]'],
    ['/api/v1/turns', 'rewrite /api/v1/turns'],
    ['/robots.txt', 'route /robots.txt'],
    ['/sitemap.xml', 'route /sitemap.xml'],
    ['/manifest.json', 'route /manifest.json'],
    ['/serwist/sw.js', 'route /serwist/[path]'],
    ['/status/products/x', 'route /status/products/[slug]'],
    ['/status/incidents/x', 'route /status/incidents/[id]'],
    ['/favicon.ico', 'public /favicon.ico'],
    ['/llms.txt', 'public /llms.txt'],
    ['/version.json', 'public /version.json'],
    ['/pdf.worker.min.mjs', 'public /pdf.worker.min.mjs'],
    ['/utils/silenceDetectorProcessor.js', 'public /utils/silenceDetectorProcessor.js'],
    ['/p/x', 'rewrite /p/:path*'],
    ['/uc/x', 'rewrite /uc/:path*'],
    ['/a/x', 'rewrite /a/:path*'],
    ['/o/acme', 'rewrite /o/:path+'],
    ['/o/acme/page/2', 'rewrite /o/:path+'],
    ['/o/acme/feed.xml', 'rewrite /o/:path+'],
    ['/embed/x', 'rewrite /embed/:path*'],
    ['/email/view/token', 'rewrite /email/view/:token'],
    ['/r/code', 'rewrite /r/:code'],
    ['/mcp', 'rewrite /mcp'],
    ['/sitemap-published.xml', 'rewrite /sitemap-published.xml'],
    ['/.well-known/jwks.json', 'rewrite /.well-known/jwks.json'],
    // Missing assets keep their 404 instead of getting the HTML shell.
    ['/_next/static/chunks/missing.js', NOT_FOUND],
    ['/_next/anything', NOT_FOUND],
    ['/missing.js', NOT_FOUND],
    ['/pdf.worker-0.0.0.min.mjs', NOT_FOUND],
    ['/assets/nope.PNG', NOT_FOUND],
    ['/missing.JS', NOT_FOUND],
    ['/font.Woff2', NOT_FOUND],
    ['/images/missing.webp', NOT_FOUND],
  ])('resolves %s to %s, not the app shell', (pathname, expected) => {
    expect(resolve(pathname)).toBe(expected);
  });

  it('uses the same extension list as isStaticAssetPath', () => {
    expect(STATIC_ASSET_EXTENSION_RE.source).toBe(`\\.(?:${STATIC_ASSET_EXTENSIONS})$`);
  });

  // The fallback's asset exclusion is a copy of isStaticAssetPath (next.config.mjs cannot import
  // TypeScript); the two must agree on every path the fallback can see.
  it.each([
    'a.js',
    'a.mjs',
    'a.cjs',
    'a.wasm',
    'a.json',
    'a.css',
    'a.js.map',
    'a.jpg',
    'a.jpeg',
    'a.png',
    'a.gif',
    'a.svg',
    'a.webp',
    'a.avif',
    'a.ico',
    'a.woff',
    'a.woff2',
    'a.ttf',
    'a.otf',
    'a.eot',
    'A.PNG',
    'notes.txt',
    'report.pdf',
    'js',
    'v1.2',
    'plain',
  ])('agrees with isStaticAssetPath on a final segment of %s', segment => {
    for (const segments of [
      ['nested', segment],
      ['admin', 'qa', 'tests', segment],
      ['status', 'tests', segment],
    ]) {
      const pathname = `/${segments.join('/')}`;
      expect(resolve(pathname) === APP_SHELL).toBe(!isStaticAssetPath(segments));
    }
  });
});
