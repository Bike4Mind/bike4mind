import { describe, expect, it } from 'vitest';
import { AppManifestSchema, UnprocessableEntityError, appIdFromUrl, appUrl, isAppId } from '@bike4mind/common';
import {
  ALICE,
  BOB,
  createBundleStore,
  createFileStorage,
  createInstalledAppStore,
  fakeRenderSource,
} from './__tests__/harness';
import {
  APP_BUNDLE_MAX_TOTAL_BYTES,
  buildAppBundle,
  deriveAppManifest,
  ownerFileKey,
  purgeOwnerBundleFiles,
  releaseAppBundle,
  runtimeFileKey,
} from './bundle';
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
  const source = { ownerId: ALICE, artifactId: 'artifact_react_app_1_1', artifactVersion: 1 };

  function bundleAdapters() {
    const installedApps = createInstalledAppStore();
    let renders = 0;
    return {
      db: { installedAppBundles: createBundleStore(), installedApps },
      storage: createFileStorage(),
      renderSource: (async renderInput => {
        renders += 1;
        return fakeRenderSource(renderInput);
      }) as typeof fakeRenderSource,
      renders: () => renders,
    };
  }

  async function hexOf(body: Uint8Array): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(body));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  it('looks the stored bundle up before rendering, so a repeat build renders and writes nothing', async () => {
    const adapters = bundleAdapters();
    const first = await buildAppBundle(source, input, adapters);
    const second = await buildAppBundle(source, input, adapters);

    expect(second).toEqual(first);
    expect(adapters.renders()).toBe(1);
    expect(adapters.db.installedAppBundles.inserts).toBe(1);
    expect(adapters.storage.puts).toBe(2);
  });

  it("stores the owner's files under the owner's prefix and runtime scripts in the shared location", async () => {
    const adapters = bundleAdapters();
    const bundle = await buildAppBundle(source, input, adapters);
    expect(bundle.runtimePaths).toEqual(['static/lib/react@18.x.js']);
    for (const file of bundle.content.files) {
      const runtime = bundle.runtimePaths.includes(file.path);
      const key = runtime ? runtimeFileKey(file.hash) : ownerFileKey(ALICE, file.hash);
      const hex = await hexOf(adapters.storage.objects.get(key)!.body);
      expect(file.hash).toBe(`sha256:${hex}`);
      expect(key).toBe(
        runtime ? `installed-apps/runtime/sha256/${hex}` : `installed-apps/owners/${ALICE}/files/sha256/${hex}`
      );
    }
  });

  it('never shares a bundle or its owner files across owners, only the runtime script', async () => {
    const adapters = bundleAdapters();
    const alices = await buildAppBundle(source, input, adapters);
    const bobs = await buildAppBundle({ ...source, ownerId: BOB }, input, adapters);

    expect(bobs.hash).toBe(alices.hash);
    expect(adapters.db.installedAppBundles.bundles.size).toBe(2);
    const entry = alices.content.files.find(file => file.path === 'index.html')!;
    expect(adapters.storage.objects.has(ownerFileKey(ALICE, entry.hash))).toBe(true);
    expect(adapters.storage.objects.has(ownerFileKey(BOB, entry.hash))).toBe(true);
    expect([...adapters.storage.objects.keys()].filter(key => key.startsWith('installed-apps/runtime/'))).toHaveLength(
      1
    );
  });

  it('answers 422 for source over the byte cap without rendering it', async () => {
    const adapters = bundleAdapters();
    const tooBig = { ...input, source: 'x'.repeat(APP_BUNDLE_MAX_TOTAL_BYTES + 1) };
    await expect(buildAppBundle(source, tooBig, adapters)).rejects.toThrow(UnprocessableEntityError);
    expect(adapters.renders()).toBe(0);
  });

  it('answers 422 when the rendered files together exceed the byte cap, storing nothing', async () => {
    const adapters = {
      ...bundleAdapters(),
      renderSource: async () => [
        { path: 'index.html', bytes: new Uint8Array(APP_BUNDLE_MAX_TOTAL_BYTES), contentType: 'text/html' },
        {
          path: 'static/lib/react@18.x.js',
          bytes: new Uint8Array(1),
          contentType: 'text/javascript',
          runtime: true as const,
        },
      ],
    };
    await expect(buildAppBundle(source, input, adapters)).rejects.toThrow(UnprocessableEntityError);
    expect(adapters.storage.objects.size).toBe(0);
  });

  it('treats a renderer that omits the entry as a server fault, storing nothing', async () => {
    const adapters = {
      ...bundleAdapters(),
      renderSource: async () => [{ path: 'other.html', bytes: new Uint8Array([1]), contentType: 'text/html' }],
    };
    await expect(buildAppBundle(source, input, adapters)).rejects.toThrow('rendered no index.html');
    expect(adapters.storage.objects.size).toBe(0);
  });
});

describe('releaseAppBundle', () => {
  const html = { kind: 'html' as const, source: '<p>same</p>', title: 'App' };
  const first = { ownerId: ALICE, artifactId: 'artifact_html_one_1_1', artifactVersion: 1 };
  const second = { ownerId: ALICE, artifactId: 'artifact_html_two_1_1', artifactVersion: 1 };

  function adapters() {
    return {
      db: { installedAppBundles: createBundleStore(), installedApps: createInstalledAppStore() },
      storage: createFileStorage(),
      renderSource: fakeRenderSource,
    };
  }

  it('deletes the record and the files no other bundle of the owner lists, keeping runtime scripts', async () => {
    const a = adapters();
    const bundle = await buildAppBundle(first, { ...html, kind: 'react' }, a);
    await releaseAppBundle(first, a);

    expect(a.db.installedAppBundles.bundles.size).toBe(0);
    const keys = [...a.storage.objects.keys()];
    expect(keys.some(key => key.startsWith(`installed-apps/owners/${ALICE}/`))).toBe(false);
    expect(keys).toEqual([runtimeFileKey(bundle.content.files.find(file => file.path !== 'index.html')!.hash)]);
  });

  it("keeps a file another of the owner's bundles still lists", async () => {
    const a = adapters();
    const kept = await buildAppBundle(second, html, a);
    await buildAppBundle(first, html, a);
    await releaseAppBundle(first, a);

    expect(a.db.installedAppBundles.bundles.size).toBe(1);
    expect(a.storage.objects.has(ownerFileKey(ALICE, kept.content.files[0]!.hash))).toBe(true);
  });

  it('keeps a bundle a live install still pins', async () => {
    const a = adapters();
    const bundle = await buildAppBundle(first, html, a);
    await a.db.installedApps.insert({
      app_id: 'a0123456789abcdef01234567' as never,
      owner_id: ALICE,
      organization_id: null,
      artifact_id: first.artifactId,
      artifact_version: 1,
      bundle_hash: bundle.hash,
      name: 'App',
      grants: [],
      declined: [],
      status: { state: 'active' },
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });
    await releaseAppBundle(first, a);
    expect(a.db.installedAppBundles.bundles.size).toBe(1);
  });
});

describe('purgeOwnerBundleFiles', () => {
  it("removes every stored file of the owner and no one else's", async () => {
    const a = {
      db: { installedAppBundles: createBundleStore() },
      storage: createFileStorage(),
      renderSource: fakeRenderSource,
    };
    const html = { kind: 'react' as const, source: '<p>x</p>', title: 'App' };
    await buildAppBundle({ ownerId: ALICE, artifactId: 'artifact_a_1_1', artifactVersion: 1 }, html, a);
    await buildAppBundle({ ownerId: BOB, artifactId: 'artifact_a_1_1', artifactVersion: 1 }, html, a);

    await purgeOwnerBundleFiles(ALICE, a.storage);
    const keys = [...a.storage.objects.keys()];
    expect(keys.some(key => key.includes(`/owners/${ALICE}/`))).toBe(false);
    expect(keys.some(key => key.includes(`/owners/${BOB}/`))).toBe(true);
    expect(keys.some(key => key.startsWith('installed-apps/runtime/'))).toBe(true);
  });

  it('refuses an owner id that is not a safe key segment', async () => {
    await expect(purgeOwnerBundleFiles('../x', createFileStorage())).rejects.toThrow('safe storage key segment');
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
