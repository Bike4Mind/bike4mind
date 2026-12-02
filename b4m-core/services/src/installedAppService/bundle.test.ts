import { describe, expect, it } from 'vitest';
import { AppManifestSchema, appIdFromUrl, appUrl, isAppId } from '@bike4mind/common';
import { createBundleStore, createFileStorage, fakeRenderSource } from './__tests__/harness';
import { buildAppBundle, bundleFileKey, deriveAppManifest } from './bundle';
import { mintAppId } from './mintAppId';

describe('deriveAppManifest', () => {
  it('names the app after the artifact, trimmed and bounded, with an index.html entry and no capabilities', () => {
    const manifest = deriveAppManifest({ title: `  ${'x'.repeat(100)}  `, description: '  Notes  ' });
    expect(AppManifestSchema.parse(manifest)).toEqual(manifest);
    expect(manifest.name).toHaveLength(80);
    expect(manifest.description).toBe('Notes');
    expect(manifest).toMatchObject({ entry: 'index.html', capabilities: [] });
  });

  it('falls back to a default name for a blank title and drops a blank description', () => {
    const manifest = deriveAppManifest({ title: '   ', description: '  ' });
    expect(manifest.name).toBe('Untitled app');
    expect(manifest).not.toHaveProperty('description');
  });
});

describe('buildAppBundle', () => {
  const input = { kind: 'react' as const, source: 'export default () => null', title: 'App' };

  it('hashes the same source to the same bundle every time and writes it once', async () => {
    const adapters = {
      db: { installedAppBundles: createBundleStore() },
      storage: createFileStorage(),
      renderSource: fakeRenderSource,
    };
    const first = await buildAppBundle(input, adapters);
    const second = await buildAppBundle(input, adapters);

    expect(second).toEqual(first);
    expect(adapters.db.installedAppBundles.inserts).toBe(1);
    expect(adapters.storage.puts).toBe(2);
  });

  it('stores each file under its own content hash', async () => {
    const adapters = {
      db: { installedAppBundles: createBundleStore() },
      storage: createFileStorage(),
      renderSource: fakeRenderSource,
    };
    const { content } = await buildAppBundle(input, adapters);
    for (const file of content.files) {
      const body = adapters.storage.objects.get(bundleFileKey(file.hash))!.body;
      const digest = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(body));
      const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      expect(file.hash).toBe(`sha256:${hex}`);
      expect(bundleFileKey(file.hash)).toBe(`installed-apps/files/sha256/${hex}`);
    }
  });

  it('treats a renderer that omits the entry as a server fault, storing nothing', async () => {
    const adapters = {
      db: { installedAppBundles: createBundleStore() },
      storage: createFileStorage(),
      renderSource: async () => [{ path: 'other.html', bytes: new Uint8Array([1]), contentType: 'text/html' }],
    };
    await expect(buildAppBundle(input, adapters)).rejects.toThrow('rendered no index.html');
    expect(adapters.storage.objects.size).toBe(0);
  });
});

describe('mintAppId', () => {
  it('mints unique ids that survive a round trip through an app URL', () => {
    const ids = Array.from({ length: 500 }, () => mintAppId());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(isAppId(id)).toBe(true);
      expect(appIdFromUrl(appUrl(id, 'index.html'))).toBe(id);
    }
  });
});
