import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AppBundleStore, type VerifiedAppBundle } from './bundleStore';
import { BundleFileRejectedError, InstalledAppsServerError } from './serverClient';
import { appId, buildBundle, bundleResponse, type BuiltBundle } from './__tests__/support';

const APP = appId('app-one');

function fakeServer(bundle: BuiltBundle, response: unknown = bundleResponse(bundle)) {
  const byUrl = new Map(bundle.downloads.map(download => [download.url, bundle.bytes.get(download.path)]));
  return {
    fetchBundle: vi.fn(async () => response),
    downloadFile: vi.fn(async (url: string, _expected?: { size: number }) => {
      const bytes = byUrl.get(url);
      if (!bytes) throw new Error(`no such download ${url}`);
      return bytes;
    }),
  };
}

async function storeRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'app-bundles-'));
}

async function filesUnder(root: string, directory: string): Promise<string[]> {
  try {
    return await readdir(join(root, directory));
  } catch {
    return [];
  }
}

async function loadOk(store: AppBundleStore, bundle: BuiltBundle): Promise<VerifiedAppBundle> {
  const loaded = await store.load(APP, bundle.descriptor.hash);
  if (loaded.status !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(loaded)}`);
  return loaded.bundle;
}

describe('AppBundleStore', () => {
  it('serves the files of a bundle that verifies, and caches it by content', async () => {
    const bundle = await buildBundle({ 'index.html': '<h1>hi</h1>', 'app.js': 'console.log(1)' });
    const root = await storeRoot();
    const server = fakeServer(bundle);
    const store = new AppBundleStore(root, server);

    const verified = await loadOk(store, bundle);
    const read = await store.readFile(verified, 'index.html');
    expect(read.status === 'ok' && new TextDecoder().decode(read.bytes)).toBe('<h1>hi</h1>');

    // A second store over the same directory needs no server at all.
    const offline = { fetchBundle: vi.fn(), downloadFile: vi.fn() };
    const again = await new AppBundleStore(root, offline).load(APP, bundle.descriptor.hash);
    expect(again.status).toBe('ok');
    expect(offline.fetchBundle).not.toHaveBeenCalled();
    expect(await filesUnder(root, 'descriptors')).toEqual([`${bundle.descriptor.hash.replace(':', '-')}.json`]);
  });

  it('refuses a descriptor whose content does not match its hash, and stores nothing', async () => {
    const bundle = await buildBundle({ 'index.html': '<h1>hi</h1>' });
    const tampered = { ...bundle.descriptor, manifest: { ...bundle.descriptor.manifest, name: 'Something else' } };
    const root = await storeRoot();
    const server = fakeServer(bundle, bundleResponse(bundle, tampered));

    const loaded = await new AppBundleStore(root, server).load(APP, bundle.descriptor.hash);

    expect(loaded).toEqual({ status: 'refused', refusal: { reason: 'unverifiable', detail: 'hash_mismatch' } });
    expect(server.downloadFile).not.toHaveBeenCalled();
    expect(await filesUnder(root, 'descriptors')).toEqual([]);
    expect(await filesUnder(root, 'blobs')).toEqual([]);
  });

  it('refuses an intact bundle that is not the one the install pinned', async () => {
    const pinned = await buildBundle({ 'index.html': 'pinned' });
    const other = await buildBundle({ 'index.html': 'other' });
    const store = new AppBundleStore(await storeRoot(), fakeServer(other));

    const loaded = await store.load(APP, pinned.descriptor.hash);

    expect(loaded).toEqual({ status: 'refused', refusal: { reason: 'unverifiable', detail: 'pin_mismatch' } });
  });

  it('refuses a downloaded file whose bytes do not match its hash, and never writes the descriptor', async () => {
    const bundle = await buildBundle({ 'index.html': 'good', 'app.js': 'good()' });
    const root = await storeRoot();
    const server = fakeServer(bundle);
    server.downloadFile.mockImplementation(async (url: string) =>
      url === bundle.downloads[1].url
        ? new TextEncoder().encode('evil()')
        : (bundle.bytes.get('index.html') ?? new Uint8Array())
    );

    const loaded = await new AppBundleStore(root, server).load(APP, bundle.descriptor.hash);

    expect(loaded).toEqual({ status: 'refused', refusal: { reason: 'unverifiable', detail: 'file_mismatch' } });
    expect(await filesUnder(root, 'descriptors')).toEqual([]);
  });

  it('asks for no more than each file declares, and refuses a download the client rejected', async () => {
    const bundle = await buildBundle({ 'index.html': 'good' });
    const server = fakeServer(bundle);
    server.downloadFile.mockRejectedValueOnce(new BundleFileRejectedError('file_mismatch', 'too large'));

    const loaded = await new AppBundleStore(await storeRoot(), server).load(APP, bundle.descriptor.hash);

    expect(server.downloadFile).toHaveBeenCalledWith(bundle.downloads[0].url, {
      size: bundle.bytes.get('index.html')?.byteLength,
    });
    expect(loaded).toEqual({ status: 'refused', refusal: { reason: 'unverifiable', detail: 'file_mismatch' } });
  });

  it('refuses a bundle using something this client does not know', async () => {
    const bundle = await buildBundle({ 'index.html': 'x' });
    // A newer format, hashed honestly: intact, but not runnable here.
    const newer = await buildBundle({ 'index.html': 'x' });
    const descriptor = { ...newer.descriptor, format_version: 99 };
    const loaded = await new AppBundleStore(
      await storeRoot(),
      fakeServer(newer, bundleResponse(newer, descriptor))
    ).load(APP, bundle.descriptor.hash);
    expect(loaded).toEqual({ status: 'refused', refusal: { reason: 'unsupported', detail: 'bundle' } });
  });

  it('refuses downloads that do not list every file exactly once', async () => {
    const bundle = await buildBundle({ 'index.html': 'x', 'a.js': 'a' });
    const response = { bundle: bundle.descriptor, downloads: [bundle.downloads[0]], expires_at: 'x' };
    const loaded = await new AppBundleStore(await storeRoot(), fakeServer(bundle, response)).load(
      APP,
      bundle.descriptor.hash
    );
    expect(loaded).toEqual({ status: 'refused', refusal: { reason: 'unverifiable', detail: 'malformed' } });
  });

  it('maps server failures to refusals', async () => {
    const bundle = await buildBundle({ 'index.html': 'x' });
    const cases = [
      [new InstalledAppsServerError({ kind: 'signed_out' }), { reason: 'signed_out' }],
      [new InstalledAppsServerError({ kind: 'http', status: 404, message: 'gone' }), { reason: 'not_installed' }],
      [
        new InstalledAppsServerError({ kind: 'http', status: 503, message: 'down' }),
        { reason: 'unavailable', detail: 'Server answered 503' },
      ],
    ] as const;
    for (const [error, refusal] of cases) {
      const server = { fetchBundle: vi.fn().mockRejectedValue(error), downloadFile: vi.fn() };
      expect(await new AppBundleStore(await storeRoot(), server).load(APP, bundle.descriptor.hash)).toEqual({
        status: 'refused',
        refusal,
      });
    }
  });

  it('never serves cached bytes that stopped matching, and refetches a cache that no longer verifies', async () => {
    const bundle = await buildBundle({ 'index.html': 'original' });
    const root = await storeRoot();
    const server = fakeServer(bundle);
    const store = new AppBundleStore(root, server);
    const verified = await loadOk(store, bundle);

    const [blob] = await filesUnder(root, 'blobs');
    await writeFile(join(root, 'blobs', blob), 'replaced on disk');
    expect(await store.readFile(verified, 'index.html')).toEqual({ status: 'corrupt' });

    // The discarded file is downloaded again on the next load rather than served.
    await loadOk(new AppBundleStore(root, server), bundle);
    expect(server.fetchBundle).toHaveBeenCalledTimes(2);
    expect(await readFile(join(root, 'blobs', blob), 'utf8')).toBe('original');
  });

  it('serves only paths the descriptor lists', async () => {
    const bundle = await buildBundle({ 'index.html': 'x' });
    const store = new AppBundleStore(await storeRoot(), fakeServer(bundle));
    const verified = await loadOk(store, bundle);
    expect(await store.readFile(verified, '../descriptors')).toEqual({ status: 'not_found' });
    expect(await store.readFile(verified, 'missing.js')).toEqual({ status: 'not_found' });
  });

  it('prunes bundles and files no kept bundle lists, keeping shared files', async () => {
    const kept = await buildBundle({ 'index.html': 'shared', 'kept.js': 'k' });
    const dropped = await buildBundle({ 'index.html': 'shared', 'dropped.js': 'd' });
    const root = await storeRoot();
    await loadOk(new AppBundleStore(root, fakeServer(kept)), kept);
    await loadOk(new AppBundleStore(root, fakeServer(dropped)), dropped);
    expect(await filesUnder(root, 'blobs')).toHaveLength(3);

    await new AppBundleStore(root, fakeServer(kept)).prune(new Set([kept.descriptor.hash]));

    expect(await filesUnder(root, 'descriptors')).toEqual([`${kept.descriptor.hash.replace(':', '-')}.json`]);
    expect(await filesUnder(root, 'blobs')).toHaveLength(2);
    expect(
      await new AppBundleStore(root, { fetchBundle: vi.fn(), downloadFile: vi.fn() }).load(APP, kept.descriptor.hash)
    ).toMatchObject({
      status: 'ok',
    });
  });
});
