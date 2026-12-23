// @vitest-environment node
// Lives outside pages/: Next compiles every .ts file there as a route, and next.config.mjs cannot be
// bundled into one.
import { describe, expect, it, vi } from 'vitest';

import nextConfig from './next.config.mjs';

// One opted-in overlay plus one that is also hardcoded, to see both the append and the dedupe.
vi.mock('./scripts/premium-packages.mjs', () => ({
  listTranspilePackages: () => ['@bike4mind/premium-opted-in', '@bike4mind/premium-overwatch'],
}));

describe('next.config rewrites', () => {
  it.each([
    ['/.well-known/assetlinks.json', '/api/well-known/assetlinks'],
    ['/.well-known/apple-app-site-association', '/api/well-known/apple-app-site-association'],
    ['/mcp', '/api/mcp'],
    ['/api/v1/turns', '/api/turns-proxy'],
    ['/email/view/:token', '/api/email/view/:token'],
  ])('maps %s to %s without a redirect', async (source, destination) => {
    const rewrites = await nextConfig.rewrites();
    const list = Array.isArray(rewrites) ? rewrites : rewrites.beforeFiles;
    expect(list).toContainEqual({ source, destination });
  });
});

describe('next.config transpilePackages', () => {
  it('keeps the hardcoded overlay packages and lists each package once', () => {
    const list = nextConfig.transpilePackages ?? [];
    expect(list).toEqual(
      expect.arrayContaining([
        '@bike4mind/premium-libreoncology',
        '@bike4mind/premium-overwatch',
        '@bike4mind/premium-interactive-meetings',
      ])
    );
    expect(new Set(list).size).toBe(list.length);
  });

  it('appends the overlays that opt in through package.json', () => {
    expect(nextConfig.transpilePackages).toContain('@bike4mind/premium-opted-in');
  });
});
