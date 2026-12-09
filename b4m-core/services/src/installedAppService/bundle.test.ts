import { describe, expect, it } from 'vitest';
import { AppManifestSchema, UnprocessableEntityError, appIdFromUrl, appUrl, isAppId } from '@bike4mind/common';
import {
  ALICE,
  BOB,
  createBundleStore,
  createFileStorage,
  createInstalledAppStore,
  fakeRenderSource,
  sourceKey,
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
import type { StoredAppBundle } from './adapters';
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
      const key = runtime ? runtimeFileKey(file.hash) : ownerFileKey(ALICE, bundle.generation, file.hash);
      const hex = await hexOf(adapters.storage.objects.get(key)!.body);
      expect(file.hash).toBe(`sha256:${hex}`);
      expect(key).toBe(
        runtime
          ? `installed-apps/runtime/sha256/${hex}`
          : `installed-apps/owners/${ALICE}/bundles/${bundle.generation}/${hex}`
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
    expect(adapters.storage.objects.has(ownerFileKey(ALICE, alices.generation, entry.hash))).toBe(true);
    expect(adapters.storage.objects.has(ownerFileKey(BOB, bobs.generation, entry.hash))).toBe(true);
    expect([...adapters.storage.objects.keys()].filter(key => key.startsWith('installed-apps/runtime/'))).toHaveLength(
      1
    );
  });

  it('deletes the files of a generation whose store failed partway, keeping no record', async () => {
    const adapters = bundleAdapters();
    adapters.storage.failPut = key => key.startsWith('installed-apps/runtime/');
    await expect(buildAppBundle(source, input, adapters)).rejects.toThrow('Storage write failed');

    expect(adapters.storage.puts).toBe(2);
    expect(
      [...adapters.storage.objects.keys()].filter(key => key.startsWith(`installed-apps/owners/${ALICE}/`))
    ).toEqual([]);
    expect(adapters.db.installedAppBundles.bundles.size).toBe(0);
  });

  it('surfaces both errors when removing the files of a partly stored generation fails too', async () => {
    const adapters = bundleAdapters();
    adapters.storage.failPut = key => key.startsWith('installed-apps/runtime/');
    adapters.storage.deletePrefix = async () => {
      throw new Error('Storage delete failed');
    };

    const failure = await buildAppBundle(source, input, adapters).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map(error => (error as Error).message)).toEqual([
      expect.stringContaining('Storage write failed'),
      'Storage delete failed',
    ]);
  });

  it('still returns the stored bundle when deleting the replaced generation fails', async () => {
    const adapters = bundleAdapters();
    await buildAppBundle(source, input, adapters);
    adapters.storage.deletePrefix = async () => {
      throw new Error('Storage delete failed');
    };

    const renamed = await buildAppBundle(source, { ...input, title: 'Renamed' }, adapters);

    expect(await adapters.db.installedAppBundles.findBySource(source)).toEqual({ ...renamed, state: 'ready' });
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

  const ownerKeys = (adapters: ReturnType<typeof bundleAdapters>) =>
    [...adapters.storage.objects.keys()].filter(key => key.startsWith(`installed-apps/owners/${ALICE}/`));

  it('replaces a bundle built from an older title in a new generation, deleting the old files', async () => {
    const adapters = bundleAdapters();
    const old = await buildAppBundle(source, input, adapters);
    const renamed = await buildAppBundle(source, { ...input, title: 'Renamed' }, adapters);

    expect(renamed.generation).not.toBe(old.generation);
    expect(renamed.hash).not.toBe(old.hash);
    expect(renamed.content.manifest.name).toBe('Renamed');
    expect(await adapters.db.installedAppBundles.findBySource(source)).toEqual({ ...renamed, state: 'ready' });
    expect(ownerKeys(adapters).every(key => key.includes(`/bundles/${renamed.generation}/`))).toBe(true);
    expect(ownerKeys(adapters)).toHaveLength(1);
  });

  it('supersedes a record stored in an older bundle format, deleting its generation', async () => {
    const adapters = bundleAdapters();
    const store = adapters.db.installedAppBundles;
    const old = await buildAppBundle(source, input, adapters);
    store.bundles.delete(sourceKey(source));
    store.outdated.set(sourceKey(source), { generation: old.generation });

    const fresh = await buildAppBundle(source, input, adapters);

    expect(fresh.generation).not.toBe(old.generation);
    expect(store.outdated.size).toBe(0);
    expect(await store.findBySource(source)).toEqual({ ...fresh, state: 'ready' });
    expect(ownerKeys(adapters).every(key => key.includes(`/bundles/${fresh.generation}/`))).toBe(true);
    expect(ownerKeys(adapters).length).toBeGreaterThan(0);
  });

  it('supersedes an older-format record that predates generations', async () => {
    const adapters = bundleAdapters();
    const store = adapters.db.installedAppBundles;
    store.outdated.set(sourceKey(source), { generation: null });

    const fresh = await buildAppBundle(source, input, adapters);

    expect(store.outdated.size).toBe(0);
    expect(await store.findBySource(source)).toEqual({ ...fresh, state: 'ready' });
  });

  it('replaces the generation it is told to discard even when its manifest matches', async () => {
    const adapters = bundleAdapters();
    const old = await buildAppBundle(source, input, adapters);
    const fresh = await buildAppBundle(source, input, adapters, { discardGeneration: old.generation });

    expect(fresh.generation).not.toBe(old.generation);
    expect(fresh.hash).toBe(old.hash);
    expect(ownerKeys(adapters).every(key => key.includes(`/bundles/${fresh.generation}/`))).toBe(true);
  });

  it('replaces a record a release has claimed, and leaves that generation to be deleted', async () => {
    const adapters = bundleAdapters();
    const old = await buildAppBundle(source, input, adapters);
    await adapters.db.installedAppBundles.claim(source, old.generation);
    const fresh = await buildAppBundle(source, input, adapters);

    expect(fresh.generation).not.toBe(old.generation);
    expect((await adapters.db.installedAppBundles.findBySource(source))?.state).toBe('ready');
    expect(ownerKeys(adapters).every(key => key.includes(`/bundles/${fresh.generation}/`))).toBe(true);
  });

  it('adopts the bundle a concurrent build stored first, deleting the generation it wrote', async () => {
    const adapters = bundleAdapters();
    const store = adapters.db.installedAppBundles;
    const race: { winner?: StoredAppBundle } = {};
    store.before.insertIfAbsent = async () => {
      store.before.insertIfAbsent = undefined;
      race.winner = await buildAppBundle(source, input, adapters);
    };
    const loser = await buildAppBundle(source, input, adapters);

    expect(race.winner).toBeDefined();
    expect(loser).toEqual(race.winner);
    expect(ownerKeys(adapters)).toHaveLength(1);
    expect(ownerKeys(adapters)[0]).toContain(`/bundles/${loser.generation}/`);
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

  it('deletes only its own generation, so another bundle of the same bytes keeps its copy', async () => {
    const a = adapters();
    const kept = await buildAppBundle(second, html, a);
    await buildAppBundle(first, html, a);
    await releaseAppBundle(first, a);

    expect(a.db.installedAppBundles.bundles.size).toBe(1);
    expect(a.storage.objects.has(ownerFileKey(ALICE, kept.generation, kept.content.files[0]!.hash))).toBe(true);
  });

  const pin = (a: ReturnType<typeof adapters>, hash: StoredAppBundle['hash']) =>
    a.db.installedApps.insert({
      app_id: 'a0123456789abcdef01234567' as never,
      owner_id: ALICE,
      organization_id: null,
      artifact_id: first.artifactId,
      artifact_version: 1,
      bundle_hash: hash,
      name: 'App',
      grants: [],
      declined: [],
      status: { state: 'active' },
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });

  it('keeps a bundle a live install still pins', async () => {
    const a = adapters();
    const bundle = await buildAppBundle(first, html, a);
    await pin(a, bundle.hash);
    await releaseAppBundle(first, a);
    expect(a.db.installedAppBundles.bundles.size).toBe(1);
  });

  it('keeps the files but never hands the record back when a pin lands between its first check and its claim', async () => {
    const a = adapters();
    const bundle = await buildAppBundle(first, html, a);
    a.db.installedAppBundles.before.claim = async () => {
      await pin(a, bundle.hash);
    };
    await releaseAppBundle(first, a);

    expect(await a.db.installedAppBundles.findBySource(first)).toEqual({ ...bundle, state: 'releasing' });
    expect(a.storage.objects.has(ownerFileKey(ALICE, bundle.generation, bundle.content.files[0]!.hash))).toBe(true);
  });

  it('takes over a leftover releasing record and deletes it once nothing pins it', async () => {
    const a = adapters();
    const bundle = await buildAppBundle(first, html, a);
    await a.db.installedAppBundles.claim(first, bundle.generation);
    await releaseAppBundle(first, a);

    expect(a.db.installedAppBundles.bundles.size).toBe(0);
    expect([...a.storage.objects.keys()].some(key => key.includes(`/bundles/${bundle.generation}/`))).toBe(false);
  });

  it('leaves a leftover releasing record and its files alone while a live install pins it', async () => {
    const a = adapters();
    const bundle = await buildAppBundle(first, html, a);
    const store = a.db.installedAppBundles;
    await store.claim(first, bundle.generation);
    const findBySource = store.findBySource;
    store.findBySource = async source => {
      const found = await findBySource(source);
      await pin(a, bundle.hash);
      return found;
    };
    await releaseAppBundle(first, a);

    expect(await findBySource(first)).toEqual({ ...bundle, state: 'releasing' });
    expect(a.storage.objects.has(ownerFileKey(ALICE, bundle.generation, bundle.content.files[0]!.hash))).toBe(true);
  });

  it('deletes the claimed generation when a build replaced the record while it held the claim', async () => {
    const a = adapters();
    const claimed = await buildAppBundle(first, html, a);
    const race: { fresh?: StoredAppBundle } = {};
    const claimedPrefix = `/bundles/${claimed.generation}/`;
    let raced = false;
    a.storage.beforeDeletePrefix = async prefix => {
      if (raced || !prefix.includes(claimedPrefix)) return;
      raced = true;
      race.fresh = await buildAppBundle(first, html, a);
    };
    await releaseAppBundle(first, a);

    const fresh = race.fresh;
    if (!fresh) throw new Error('The racing build did not run');
    expect(await a.db.installedAppBundles.findBySource(first)).toEqual({ ...fresh, state: 'ready' });
    const keys = [...a.storage.objects.keys()];
    expect(keys.some(key => key.includes(`/bundles/${claimed.generation}/`))).toBe(false);
    expect(keys.some(key => key.includes(`/bundles/${fresh.generation}/`))).toBe(true);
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
