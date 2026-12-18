// @vitest-environment node
// A build-step metadata route; it only lives under app/ because Next requires it there.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CANONICAL_ORIGIN is read at module scope, so each case re-imports against its own mock.
async function loadRobotsModule(canonicalOrigin: string, overlays: unknown[] = []) {
  vi.resetModules();
  vi.doMock('@client/config/general', () => ({ CANONICAL_ORIGIN: canonicalOrigin }));
  vi.doMock('./premium-generated/premiumRouteIndexing.generated', () => ({
    premiumRouteIndexing: overlays,
  }));
  return import('./robots');
}

async function loadRobots(canonicalOrigin: string, overlays: unknown[] = []) {
  return (await loadRobotsModule(canonicalOrigin, overlays)).default();
}

// The stage is read when robots() runs; pin it so a stray shell value cannot flip the policy.
beforeEach(() => vi.stubEnv('NEXT_PUBLIC_SEED_STAGE_NAME', ''));
afterEach(() => {
  vi.doUnmock('@client/config/general');
  vi.unstubAllEnvs();
});

describe('robots.txt per stage', () => {
  it.each(['dev', 'pr1234', 'someone'])('disallows everything on the %s stage', async stage => {
    vi.stubEnv('NEXT_PUBLIC_SEED_STAGE_NAME', stage);
    const result = await loadRobots('https://example.test', [{ sitemapPaths: ['/x'], disallowPaths: [] }]);

    expect(result).toEqual({ rules: [{ userAgent: '*', disallow: '/' }] });
  });

  it.each(['production', ''])('publishes the crawl policy on stage %j', async stage => {
    vi.stubEnv('NEXT_PUBLIC_SEED_STAGE_NAME', stage);
    const result = await loadRobots('https://example.test');
    const rule = Array.isArray(result.rules) ? result.rules[0] : result.rules;

    expect(rule?.allow).toBe('/');
    expect(rule?.disallow).toContain('/admin');
  });
});

describe('robots.txt', () => {
  it('allows the site and disallows the core private surfaces', async () => {
    const result = await loadRobots('https://example.test');
    const rule = Array.isArray(result.rules) ? result.rules[0] : result.rules;

    expect(rule?.userAgent).toBe('*');
    expect(rule?.allow).toBe('/');
    // Literals, not a re-read of the constant the file under test already imports.
    for (const path of ['/api/', '/login', '/admin', '/notebooks', '/organizations', '/profile']) {
      expect(rule?.disallow).toContain(path);
    }
  });

  // The URL is the credential on these, and they already carry a per-response
  // `X-Robots-Tag: noindex`. Blocking the fetch would hide that header from the crawler
  // while leaving the URL indexable from any link to it.
  it('leaves the capability-token share surfaces crawlable', async () => {
    const result = await loadRobots('https://example.test');
    const rule = Array.isArray(result.rules) ? result.rules[0] : result.rules;
    const disallow = (rule?.disallow ?? []) as string[];

    // Prefix-of-URL matching, the direction robots.txt actually uses.
    for (const url of ['/p/abc', '/a/shareToken', '/a/shareToken/asset.png', '/uc/abc', '/embed/abc']) {
      expect(disallow.filter(pattern => url.startsWith(pattern))).toEqual([]);
    }
  });

  // The static sitemap is advertised only when it has entries; the published-pages sitemap
  // is database-backed, so it is advertised whenever an origin is configured.
  it('lists only the published-pages sitemap when the static one has nothing to list', async () => {
    expect((await loadRobots('https://example.test')).sitemap).toEqual(['https://example.test/sitemap-published.xml']);
  });

  it('omits the sitemap line when no origin is configured', async () => {
    const result = await loadRobots('', [{ sitemapPaths: ['/x'], disallowPaths: [] }]);
    expect(result).not.toHaveProperty('sitemap');
  });

  it('points at both absolute sitemap urls once an overlay contributes a path', async () => {
    const result = await loadRobots('https://example.test/', [{ sitemapPaths: ['/x'], disallowPaths: [] }]);
    expect(result.sitemap).toEqual(['https://example.test/sitemap.xml', 'https://example.test/sitemap-published.xml']);
  });

  // The single line that makes this a build-time file rather than per-request Lambda
  // work. Dropping it in a refactor would give a green build and green tests, with no
  // signal short of a latency graph.
  it('is statically generated', async () => {
    expect((await loadRobotsModule('https://example.test')).dynamic).toBe('force-static');
  });
});
