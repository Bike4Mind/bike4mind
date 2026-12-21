import { describe, expect, it } from 'vitest';
import { createArtifactId } from '../utils/artifactHelpers';
import { InstallAppRequestSchema } from './api';
import { AppBridgeAppInfoResultSchema } from './bridge';
import { AppBundleDescriptorSchema, type AppBundleFile } from './bundle';
import { computeAppBundleHash, readAppBundle } from './bundleHash';
import { InstalledAppSchema } from './installRecord';
import type { AppManifest } from './manifest';
import { ArtifactIdStringSchema } from './primitives';

const REAL_ID = createArtifactId('react', 'pomodoro-timer');
const HASH = `sha256:${'c'.repeat(64)}`;
const AT = '2026-12-01T00:00:00.000Z';

const manifest: AppManifest = {
  manifest_version: 1,
  api_version: 1,
  name: 'Pomodoro',
  entry: 'index.html',
  capabilities: [],
};
const files: AppBundleFile[] = [{ path: 'index.html', size: 1, hash: HASH, content_type: 'text/html' }];

describe('ArtifactIdStringSchema', () => {
  it.each([
    ['a minted id', REAL_ID],
    ['a legacy ObjectId-shaped id', '664f1c2b9a1e4d0012ab34cd'],
    ['a legacy two-part id', 'artifact_1700000000000_abc123'],
  ])('accepts %s', (_name, id) => {
    expect(ArtifactIdStringSchema.parse(id)).toBe(id);
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['a control character', 'artifact_a\nb'],
    ['a NUL', 'artifact\u0000x'],
    ['longer than the public artifact id', 'a'.repeat(201)],
  ])('rejects %s', (_name, id) => {
    expect(ArtifactIdStringSchema.safeParse(id).success).toBe(false);
  });
});

describe('a real artifact id through every installed-app shape', () => {
  it('is accepted by the install request', () => {
    expect(InstallAppRequestSchema.parse({ artifact_id: REAL_ID, artifact_version: 1, grants: [] }).artifact_id).toBe(
      REAL_ID
    );
  });

  it('is accepted by the install record', () => {
    const record = InstalledAppSchema.parse({
      app_id: 'a0123456789abcdef01234567',
      owner_id: '64a0000000000000000000a1',
      organization_id: null,
      artifact_id: REAL_ID,
      artifact_version: 1,
      bundle_hash: HASH,
      name: 'Pomodoro',
      grants: [],
      declined: [],
      status: { state: 'active' },
      created_at: AT,
      updated_at: AT,
    });
    expect(record.artifact_id).toBe(REAL_ID);
  });

  it('is accepted by the bundle descriptor, whose hash does not depend on it', async () => {
    const hash = await computeAppBundleHash({ manifest, files });
    const descriptor = { format_version: 1, hash, artifact_id: REAL_ID, artifact_version: 1, manifest, files };

    expect(AppBundleDescriptorSchema.parse(descriptor).artifact_id).toBe(REAL_ID);
    const read = await readAppBundle(descriptor);
    expect(read.status).toBe('ok');
    expect((await readAppBundle({ ...descriptor, artifact_id: '664f1c2b9a1e4d0012ab34cd' })).status).toBe('ok');
  });

  it('is accepted by app.info', () => {
    const info = AppBridgeAppInfoResultSchema.parse({
      appId: 'a0123456789abcdef01234567',
      name: 'Pomodoro',
      artifactId: REAL_ID,
      artifactVersion: 1,
      grantedCapabilities: [],
    });
    expect(info.artifactId).toBe(REAL_ID);
  });
});
