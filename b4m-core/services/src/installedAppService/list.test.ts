import { beforeEach, describe, expect, it } from 'vitest';
import { ALICE, BOB, createHarness, ORG_A, ORG_B, type Harness } from './__tests__/harness';
import { install } from './install';
import { list } from './list';
import { revoke } from './revoke';

let h: Harness;

beforeEach(() => {
  h = createHarness();
});

async function installFor(userId: string, artifactId: string, organizationId?: string) {
  h.addArtifact({ id: artifactId, userId, organizationId });
  return install(userId, { artifact_id: artifactId, artifact_version: 1, grants: [] }, h.adapters);
}

describe('list', () => {
  it("returns only the caller's installs, newest first, a page at a time", async () => {
    const first = await installFor(ALICE, 'a1');
    const second = await installFor(ALICE, 'a2');
    const third = await installFor(ALICE, 'a3');
    await installFor(BOB, 'b1');

    const pageOne = await list(ALICE, { limit: 2 }, h.adapters);
    expect(pageOne.items.map(item => item.app_id)).toEqual([third.app_id, second.app_id]);
    expect(pageOne.nextAfterId).not.toBeNull();

    const pageTwo = await list(ALICE, { limit: 2, afterId: pageOne.nextAfterId ?? undefined }, h.adapters);
    expect(pageTwo.items.map(item => item.app_id)).toEqual([first.app_id]);
    expect(pageTwo.nextAfterId).toBeNull();
  });

  describe('artifact standing', () => {
    it('revokes an install whose artifact is gone and releases its bundle, without a launch', async () => {
      const installed = await installFor(ALICE, 'a1');
      h.updateArtifact('a1', { deletedAt: new Date() });

      const page = await list(ALICE, { limit: 10 }, h.adapters);

      expect(page.items[0]).toMatchObject({
        app_id: installed.app_id,
        status: { state: 'revoked', reason: 'artifact_deleted' },
      });
      expect(h.installedAppBundles.bundles.size).toBe(0);
      expect([...h.storage.objects.keys()].some(key => key.includes(`/owners/${ALICE}/`))).toBe(false);
    });

    it('disables an install whose owner lost read access and restores it when access returns', async () => {
      h.addArtifact({ id: 'b1', userId: BOB, visibility: 'public' });
      const installed = await install(ALICE, { artifact_id: 'b1', artifact_version: 1, grants: [] }, h.adapters);

      h.updateArtifact('b1', { visibility: 'private' });
      expect((await list(ALICE, { limit: 10 }, h.adapters)).items[0]?.status).toMatchObject({
        state: 'disabled',
        reason: 'access_lost',
      });

      h.updateArtifact('b1', { visibility: 'public' });
      expect((await list(ALICE, { limit: 10 }, h.adapters)).items[0]).toMatchObject({
        app_id: installed.app_id,
        status: { state: 'active' },
      });
    });

    it('writes nothing for installs whose standing already matches', async () => {
      await installFor(ALICE, 'a1');
      const before = h.installedApps.rows.map(row => row.record.updated_at);
      h.advance(60_000);

      await list(ALICE, { limit: 10 }, h.adapters);

      expect(h.installedApps.rows.map(row => row.record.updated_at)).toEqual(before);
    });
  });

  describe('setting', () => {
    it("disables the organization's active installs when it goes off and restores them when it comes back", async () => {
      h.joinOrg(ALICE, ORG_A);
      const installed = await installFor(ALICE, 'a1', ORG_A);
      const revoked = await installFor(ALICE, 'a2', ORG_A);
      await revoke(ALICE, revoked.app_id, h.adapters);

      h.setOrgSetting(ORG_A, false);
      h.advance(1000);
      const off = await list(ALICE, { limit: 10 }, h.adapters);
      const disabled = off.items.find(item => item.app_id === installed.app_id);
      expect(disabled?.status).toEqual({
        state: 'disabled',
        reason: 'organization_setting',
        disabled_at: '2026-12-01T00:00:01.000Z',
        disabled_by: { kind: 'system' },
      });
      expect(off.items.find(item => item.app_id === revoked.app_id)?.status.state).toBe('revoked');

      h.advance(1000);
      const stillOff = await list(ALICE, { limit: 10 }, h.adapters);
      expect(stillOff.items.find(item => item.app_id === installed.app_id)?.status).toEqual(disabled?.status);

      h.setOrgSetting(ORG_A, true);
      const on = await list(ALICE, { limit: 10 }, h.adapters);
      expect(on.items.find(item => item.app_id === installed.app_id)?.status).toEqual({ state: 'active' });
      expect(on.items.find(item => item.app_id === revoked.app_id)?.status.state).toBe('revoked');
    });

    it('leaves an install disabled for another reason alone when the setting comes back on', async () => {
      h.addArtifact({ id: 'b1', userId: BOB, visibility: 'public' });
      await install(ALICE, { artifact_id: 'b1', artifact_version: 1, grants: [] }, h.adapters);
      h.updateArtifact('b1', { visibility: 'private' });
      const accessLost = (await list(ALICE, { limit: 10 }, h.adapters)).items[0]?.status;
      expect(accessLost).toMatchObject({ state: 'disabled', reason: 'access_lost' });

      h.setPlatformSetting(false);
      await list(ALICE, { limit: 10 }, h.adapters);
      h.setPlatformSetting(true);

      expect((await list(ALICE, { limit: 10 }, h.adapters)).items[0]?.status).toEqual(accessLost);
    });

    it("applies an organization's switch only to that organization's installs", async () => {
      h.joinOrg(ALICE, ORG_A);
      h.joinOrg(ALICE, ORG_B);
      const personal = await installFor(ALICE, 'p1');
      const orgA = await installFor(ALICE, 'oa', ORG_A);
      const orgB = await installFor(ALICE, 'ob', ORG_B);
      h.setOrgSetting(ORG_A, false);

      const page = await list(ALICE, { limit: 10 }, h.adapters);
      const state = (appId: string) => page.items.find(item => item.app_id === appId)?.status;
      expect(state(orgA.app_id)).toMatchObject({ state: 'disabled', reason: 'organization_setting' });
      expect(state(personal.app_id)).toEqual({ state: 'active' });
      expect(state(orgB.app_id)).toEqual({ state: 'active' });
    });

    it('disables with platform_setting when the platform turns Artifacts off, and restores it', async () => {
      h.joinOrg(ALICE, ORG_A);
      const personal = await installFor(ALICE, 'p1');
      const orgA = await installFor(ALICE, 'oa', ORG_A);
      h.setArtifactsEnabled(false);

      const off = await list(ALICE, { limit: 10 }, h.adapters);
      for (const item of off.items)
        expect(item.status).toMatchObject({ state: 'disabled', reason: 'platform_setting' });

      h.setArtifactsEnabled(true);
      const on = await list(ALICE, { limit: 10 }, h.adapters);
      expect(on.items.map(item => item.status)).toEqual([{ state: 'active' }, { state: 'active' }]);
      expect([personal.app_id, orgA.app_id]).toEqual(expect.arrayContaining(on.items.map(item => item.app_id)));
    });

    it('relabels a platform-disabled install when the platform comes back but its organization is still off', async () => {
      h.joinOrg(ALICE, ORG_A);
      const orgA = await installFor(ALICE, 'oa', ORG_A);
      h.setArtifactsEnabled(false);
      await list(ALICE, { limit: 10 }, h.adapters);
      h.setOrgSetting(ORG_A, false);
      h.setArtifactsEnabled(true);

      const page = await list(ALICE, { limit: 10 }, h.adapters);
      expect(page.items.find(item => item.app_id === orgA.app_id)?.status).toMatchObject({
        state: 'disabled',
        reason: 'organization_setting',
      });
    });

    it("never touches other users' installs", async () => {
      h.joinOrg(ALICE, ORG_A);
      const bobs = await installFor(BOB, 'b1', ORG_A);
      h.setOrgSetting(ORG_A, false);
      await list(ALICE, { limit: 10 }, h.adapters);
      expect((await h.installedApps.findByAppId(bobs.app_id))?.status.state).toBe('active');
    });
  });
});
