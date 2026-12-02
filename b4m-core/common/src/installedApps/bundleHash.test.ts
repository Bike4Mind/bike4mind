import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AppBundleDescriptor, AppBundleFile } from './bundle';
import { appBundleHashInput, computeAppBundleHash, verifyAppBundleHash } from './bundleHash';
import type { AppManifest } from './manifest';

const manifest: AppManifest = {
  manifest_version: 1,
  api_version: 1,
  name: 'Pomodoro',
  entry: 'index.html',
  capabilities: [{ kind: 'tray' }, { kind: 'file_system', access: 'read' }],
};

const file = (path: string, digit: string): AppBundleFile => ({
  path,
  size: 10,
  hash: `sha256:${digit.repeat(64)}`,
  content_type: 'text/html',
});

const files = [file('index.html', 'a'), file('js/app.js', 'b')];

describe('appBundleHashInput', () => {
  it('is canonical JSON: sorted keys, sorted files and capabilities, no undefined members', () => {
    expect(appBundleHashInput({ manifest: { ...manifest, description: undefined }, files })).toBe(
      '{"files":[' +
        `{"content_type":"text/html","hash":"sha256:${'a'.repeat(64)}","path":"index.html","size":10},` +
        `{"content_type":"text/html","hash":"sha256:${'b'.repeat(64)}","path":"js/app.js","size":10}],` +
        '"format":"b4m-app-bundle/1",' +
        '"manifest":{"api_version":1,"capabilities":[{"access":"read","kind":"file_system"},{"kind":"tray"}],' +
        '"entry":"index.html","manifest_version":1,"name":"Pomodoro"}}'
    );
  });
});

describe('computeAppBundleHash', () => {
  it('is sha256 of the canonical input, tagged with the algorithm', async () => {
    const expected = createHash('sha256').update(appBundleHashInput({ manifest, files })).digest('hex');
    expect(await computeAppBundleHash({ manifest, files })).toBe(`sha256:${expected}`);
  });

  it('ignores file order, capability order and key order', async () => {
    const reordered: AppManifest = {
      capabilities: [...manifest.capabilities].reverse(),
      name: manifest.name,
      entry: manifest.entry,
      api_version: manifest.api_version,
      manifest_version: manifest.manifest_version,
    };
    expect(await computeAppBundleHash({ manifest: reordered, files: [...files].reverse() })).toBe(
      await computeAppBundleHash({ manifest, files })
    );
  });

  it.each([
    ['a file hash', { manifest, files: [file('index.html', 'c'), files[1]] }],
    ['a file path', { manifest, files: [file('main.html', 'a'), files[1]] }],
    ['a file content type', { manifest, files: [{ ...files[0], content_type: 'text/plain' }, files[1]] }],
    ['the manifest', { manifest: { ...manifest, name: 'Timer' }, files }],
  ])('changes when %s changes', async (_label, changed) => {
    expect(await computeAppBundleHash(changed)).not.toBe(await computeAppBundleHash({ manifest, files }));
  });
});

describe('verifyAppBundleHash', () => {
  it('accepts a descriptor whose hash matches its content and rejects one that does not', async () => {
    const descriptor: AppBundleDescriptor = {
      format_version: 1,
      hash: await computeAppBundleHash({ manifest, files }),
      artifact_id: '664f1c2b9a1e4d0012ab34cd',
      artifact_version: 3,
      manifest,
      files,
    };
    expect(await verifyAppBundleHash(descriptor)).toBe(true);
    expect(await verifyAppBundleHash({ ...descriptor, files: [files[0]] })).toBe(false);
    // Content-addressed: the artifact a bundle came from is not part of its hash.
    expect(await verifyAppBundleHash({ ...descriptor, artifact_version: 4 })).toBe(true);
  });
});
