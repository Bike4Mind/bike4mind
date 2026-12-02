import { describe, expect, it } from 'vitest';
import type { AppBundleDescriptor, AppBundleFile } from './bundle';
import { appBundleHashInput, computeAppBundleHash, readAppBundle } from './bundleHash';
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

// Computed outside this code (Python hashlib over the input string pinned below), so a change to
// the derivation cannot pass by agreeing with itself.
const EXPECTED_HASH = 'sha256:7a1ceca929d5ca0bacf754eec386bb3cb9df409f390320c79b8a2ad885c6c738';

async function descriptorFor(content: { manifest: object; files: readonly object[] }): Promise<AppBundleDescriptor> {
  return {
    format_version: 1,
    // The builder hashes what it sends; a test sending extra fields hashes them the same way.
    hash: await computeAppBundleHash(content as Parameters<typeof computeAppBundleHash>[0]),
    artifact_id: '664f1c2b9a1e4d0012ab34cd',
    artifact_version: 3,
    manifest: content.manifest as AppManifest,
    files: content.files as AppBundleFile[],
  };
}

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
  it('matches a sha256 digest computed independently', async () => {
    expect(await computeAppBundleHash({ manifest, files })).toBe(EXPECTED_HASH);
  });

  it('ignores file order, capability order and key order', async () => {
    const reordered: AppManifest = {
      capabilities: [...manifest.capabilities].reverse(),
      name: manifest.name,
      entry: manifest.entry,
      api_version: manifest.api_version,
      manifest_version: manifest.manifest_version,
    };
    expect(await computeAppBundleHash({ manifest: reordered, files: [...files].reverse() })).toBe(EXPECTED_HASH);
  });

  it.each([
    ['a file hash', { manifest, files: [file('index.html', 'c'), files[1]] }],
    ['a file path', { manifest, files: [file('main.html', 'a'), files[1]] }],
    ['a file content type', { manifest, files: [{ ...files[0], content_type: 'text/plain' }, files[1]] }],
    ['the manifest', { manifest: { ...manifest, name: 'Timer' }, files }],
  ])('changes when %s changes', async (_label, changed) => {
    expect(await computeAppBundleHash(changed)).not.toBe(EXPECTED_HASH);
  });
});

describe('readAppBundle', () => {
  it('returns the parsed bundle when the hash matches', async () => {
    const descriptor = await descriptorFor({ manifest, files });
    expect(await readAppBundle(JSON.parse(JSON.stringify(descriptor)))).toEqual({ status: 'ok', bundle: descriptor });
  });

  it('does not tie the hash to the artifact a bundle came from', async () => {
    const descriptor = await descriptorFor({ manifest, files });
    expect((await readAppBundle({ ...descriptor, artifact_version: 4 })).status).toBe('ok');
  });

  it('reports tampered content as a hash mismatch', async () => {
    const descriptor = await descriptorFor({ manifest, files });
    const result = await readAppBundle({ ...descriptor, manifest: { ...manifest, name: 'Evil' } });
    expect(result).toEqual({ status: 'hash_mismatch', issues: [expect.stringMatching(/^hash: expected /)] });
  });

  it('hashes fields it does not know, so a newer field cannot be altered unnoticed', async () => {
    const newer = { ...manifest, window: { width: 400 } };
    const descriptor = await descriptorFor({ manifest: newer, files });
    const tampered = await readAppBundle({ ...descriptor, manifest: { ...newer, window: { width: 9999 } } });
    expect(tampered.status).toBe('hash_mismatch');
    // Intact, the unknown field is stripped only after the hash was checked over it.
    const intact = await readAppBundle(descriptor);
    expect(intact.status).toBe('ok');
  });

  it('fails closed, as a value and not a throw, on an unknown capability kind', async () => {
    const newer = { ...manifest, capabilities: [{ kind: 'camera' }] };
    const result = await readAppBundle(await descriptorFor({ manifest: newer, files }));
    expect(result).toEqual({
      status: 'unsupported',
      issues: [expect.stringMatching(/^manifest\.capabilities\.0\.kind: /)],
    });
  });

  it('fails closed on a newer manifest format', async () => {
    const result = await readAppBundle(await descriptorFor({ manifest: { ...manifest, manifest_version: 2 }, files }));
    expect(result).toEqual({ status: 'unsupported', issues: [expect.stringMatching(/^manifest\.manifest_version: /)] });
  });

  it.each([
    ['not an object', 'nope', '(root)'],
    ['no hash', { manifest, files }, 'hash'],
    [
      'capabilities that are not a list',
      { hash: EXPECTED_HASH, manifest: { ...manifest, capabilities: 1 }, files },
      'manifest.capabilities',
    ],
  ])('reports %s as malformed at its field', async (_label, received, path) => {
    const result = await readAppBundle(received);
    expect(result.status).toBe('malformed');
    expect(result.status !== 'ok' && result.issues[0]?.startsWith(`${path}: `)).toBe(true);
  });

  it('reports a non-JSON value as malformed instead of throwing', async () => {
    const result = await readAppBundle({ hash: EXPECTED_HASH, manifest: { ...manifest, size: 10n }, files });
    expect(result.status).toBe('malformed');
  });
});
