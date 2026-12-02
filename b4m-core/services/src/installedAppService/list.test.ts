import { beforeEach, describe, expect, it } from 'vitest';
import { ALICE, BOB, createHarness, ORG_A, type Harness } from './__tests__/harness';
import { install } from './install';
import { list } from './list';
import { revoke } from './revoke';

let h: Harness;

beforeEach(() => {
  h = createHarness();
});

async function installFor(userId: string, artifactId: string) {
  h.addArtifact({ id: artifactId, userId });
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

  describe('organization setting', () => {
    it('disables active installs when it goes off and restores them when it comes back', async () => {
      h.joinOrg(ALICE, ORG_A);
      const installed = await installFor(ALICE, 'a1');
      const revoked = await installFor(ALICE, 'a2');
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
      const installed = await installFor(ALICE, 'a1');
      const accessLost = {
        state: 'disabled' as const,
        reason: 'access_lost' as const,
        disabled_at: '2026-12-01T00:00:00.000Z',
        disabled_by: { kind: 'system' as const },
      };
      await h.installedApps.transitionStatus({ appId: installed.app_id }, { state: 'active' }, accessLost, new Date());

      const page = await list(ALICE, { limit: 10 }, h.adapters);
      expect(page.items[0]?.status).toEqual(accessLost);
    });

    it("never touches other users' installs", async () => {
      h.joinOrg(ALICE, ORG_A);
      const bobs = await installFor(BOB, 'b1');
      h.setOrgSetting(ORG_A, false);
      await list(ALICE, { limit: 10 }, h.adapters);
      expect((await h.installedApps.findByAppId(bobs.app_id))?.status.state).toBe('active');
    });
  });
});
