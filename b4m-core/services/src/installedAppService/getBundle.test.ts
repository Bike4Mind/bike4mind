import { beforeEach, describe, expect, it } from 'vitest';
import { AppBundleFetchResponseSchema, ForbiddenError, NotFoundError, readAppBundle } from '@bike4mind/common';
import { ALICE, BOB, CAROL, createHarness, ORG_A, T0, type Harness } from './__tests__/harness';
import { bundleFileKey } from './bundle';
import { APP_BUNDLE_DOWNLOAD_TTL_SECONDS, getBundle } from './getBundle';
import { install } from './install';
import { revoke } from './revoke';

let h: Harness;

beforeEach(() => {
  h = createHarness();
});

async function installReact(userId: string, artifactId: string, artifactOwner = userId) {
  h.addArtifact({
    id: artifactId,
    userId: artifactOwner,
    type: 'react',
    canRead: [userId],
    versions: { 1: 'export default () => null' },
  });
  return install(userId, { artifact_id: artifactId, artifact_version: 1, grants: [] }, h.adapters);
}

describe('getBundle', () => {
  it('returns the verified descriptor and one https download per file, expiring after the TTL', async () => {
    const installed = await installReact(ALICE, 'a1');

    const response = await getBundle(ALICE, installed.app_id, h.adapters);

    expect(AppBundleFetchResponseSchema.parse(response)).toEqual(response);
    expect(response.bundle).toMatchObject({
      hash: installed.bundle_hash,
      artifact_id: 'a1',
      artifact_version: 1,
    });
    expect((await readAppBundle(response.bundle)).status).toBe('ok');
    expect(response.downloads).toEqual(
      response.bundle.files.map(file => ({
        path: file.path,
        url: `https://files.example.test/${bundleFileKey(file.hash)}?expires=${APP_BUNDLE_DOWNLOAD_TTL_SECONDS}`,
      }))
    );
    expect(response.expires_at).toBe(new Date(T0.getTime() + APP_BUNDLE_DOWNLOAD_TTL_SECONDS * 1000).toISOString());
  });

  it('answers 404 to anyone but the owner, an organization admin included', async () => {
    h.joinOrg(ALICE, ORG_A);
    h.makeAdmin(CAROL, ORG_A);
    const installed = await installReact(ALICE, 'a1');

    await expect(getBundle(BOB, installed.app_id, h.adapters)).rejects.toThrow(NotFoundError);
    await expect(getBundle(CAROL, installed.app_id, h.adapters)).rejects.toThrow(NotFoundError);
    await expect(getBundle(ALICE, 'missing', h.adapters)).rejects.toThrow(NotFoundError);
  });

  it('answers 403 for a revoked install', async () => {
    const installed = await installReact(ALICE, 'a1');
    await revoke(ALICE, installed.app_id, h.adapters);
    await expect(getBundle(ALICE, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);
  });

  it('answers 403 while the organization setting is off, and disables the install', async () => {
    h.joinOrg(ALICE, ORG_A);
    const installed = await installReact(ALICE, 'a1');
    h.setOrgSetting(ORG_A, false);

    await expect(getBundle(ALICE, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);
    expect((await h.installedApps.findByAppId(installed.app_id))?.status).toMatchObject({
      state: 'disabled',
      reason: 'organization_setting',
    });

    h.setOrgSetting(ORG_A, true);
    await expect(getBundle(ALICE, installed.app_id, h.adapters)).resolves.toHaveProperty('bundle');
  });

  it('answers 403 while the platform Artifacts setting is off', async () => {
    const installed = await installReact(ALICE, 'a1');
    h.setArtifactsEnabled(false);

    await expect(getBundle(ALICE, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);

    h.setArtifactsEnabled(true);
    await expect(getBundle(ALICE, installed.app_id, h.adapters)).resolves.toHaveProperty('bundle');
  });

  it('revokes the install for good when the pinned artifact is deleted', async () => {
    const installed = await installReact(ALICE, 'a1');
    h.updateArtifact('a1', { deletedAt: new Date('2026-12-01T00:00:00Z') });

    await expect(getBundle(ALICE, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);
    expect((await h.installedApps.findByAppId(installed.app_id))?.status).toEqual({
      state: 'revoked',
      reason: 'artifact_deleted',
      revoked_at: T0.toISOString(),
      revoked_by: { kind: 'system' },
    });

    h.updateArtifact('a1', { deletedAt: null });
    await expect(getBundle(ALICE, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);
  });

  it('disables the install while the owner cannot read the artifact, and restores it when they can', async () => {
    const installed = await installReact(ALICE, 'shared', BOB);
    h.updateArtifact('shared', { canRead: [] });

    await expect(getBundle(ALICE, installed.app_id, h.adapters)).rejects.toThrow(ForbiddenError);
    expect((await h.installedApps.findByAppId(installed.app_id))?.status).toMatchObject({
      state: 'disabled',
      reason: 'access_lost',
      disabled_by: { kind: 'system' },
    });

    h.updateArtifact('shared', { canRead: [ALICE] });
    await expect(getBundle(ALICE, installed.app_id, h.adapters)).resolves.toHaveProperty('bundle');
    expect((await h.installedApps.findByAppId(installed.app_id))?.status).toEqual({ state: 'active' });
  });

  it('fails closed (a server error, not a bundle) when stored content no longer matches its hash', async () => {
    const installed = await installReact(ALICE, 'a1');
    const stored = h.installedAppBundles.bundles.get(installed.bundle_hash);
    if (!stored) throw new Error('bundle not stored');
    stored.files[0] = { ...stored.files[0]!, size: stored.files[0]!.size + 1 };

    const attempt = getBundle(ALICE, installed.app_id, h.adapters);
    await expect(attempt).rejects.toThrow(/failed verification \(hash_mismatch\)/);
    await expect(attempt).rejects.not.toBeInstanceOf(ForbiddenError);
  });

  it('fails closed when the stored bundle is missing', async () => {
    const installed = await installReact(ALICE, 'a1');
    h.installedAppBundles.bundles.clear();
    await expect(getBundle(ALICE, installed.app_id, h.adapters)).rejects.toThrow(/is missing/);
  });
});
