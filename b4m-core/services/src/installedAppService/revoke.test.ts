import { beforeEach, describe, expect, it } from 'vitest';
import { NotFoundError, type InstalledApp } from '@bike4mind/common';
import { ALICE, BOB, CAROL, createHarness, ORG_A, ORG_B, type Harness } from './__tests__/harness';
import { install } from './install';
import { list } from './list';
import { revoke } from './revoke';

let h: Harness;

beforeEach(() => {
  h = createHarness();
});

async function installFor(userId: string, artifactId: string, organizationId?: string): Promise<InstalledApp> {
  h.addArtifact({ id: artifactId, userId, organizationId });
  return install(userId, { artifact_id: artifactId, artifact_version: 1, grants: [] }, h.adapters);
}

describe('revoke', () => {
  it('lets the owner revoke, recording the owner as actor and user_request as reason', async () => {
    const installed = await installFor(ALICE, 'a1');
    h.advance(60_000);

    const revoked = await revoke(ALICE, installed.app_id, h.adapters);

    expect(revoked.status).toEqual({
      state: 'revoked',
      reason: 'user_request',
      revoked_at: '2026-12-01T00:01:00.000Z',
      revoked_by: { kind: 'user', user_id: ALICE },
    });
    expect(revoked.updated_at).toBe('2026-12-01T00:01:00.000Z');
    expect(await h.installedApps.findByAppId(installed.app_id)).toEqual(revoked);
  });

  it('is idempotent: a second revoke returns the first one unchanged', async () => {
    const installed = await installFor(ALICE, 'a1');
    const first = await revoke(ALICE, installed.app_id, h.adapters);
    h.advance(60_000);

    expect(await revoke(ALICE, installed.app_id, h.adapters)).toEqual(first);
  });

  it("lets an admin of the install's organization revoke a member's install, as org_admin", async () => {
    h.joinOrg(ALICE, ORG_A);
    h.makeAdmin(CAROL, ORG_A);
    const installed = await installFor(ALICE, 'a1', ORG_A);
    expect(installed.organization_id).toBe(ORG_A);

    const revoked = await revoke(CAROL, installed.app_id, h.adapters);

    expect(revoked.status).toMatchObject({
      state: 'revoked',
      reason: 'org_admin_request',
      revoked_by: { kind: 'org_admin', user_id: CAROL },
    });
  });

  it.each([
    ['another user', BOB, () => {}],
    ['an admin of a different organization', CAROL, () => h.makeAdmin(CAROL, ORG_B)],
  ])('answers 404 to %s', async (_name, caller, setup) => {
    h.joinOrg(ALICE, ORG_A);
    setup();
    const installed = await installFor(ALICE, 'a1', ORG_A);

    await expect(revoke(caller, installed.app_id, h.adapters)).rejects.toThrow(NotFoundError);
    expect((await h.installedApps.findByAppId(installed.app_id))?.status.state).toBe('active');
  });

  it('gives an organization admin no reach into a personal install', async () => {
    h.joinOrg(ALICE, ORG_A);
    h.makeAdmin(CAROL, ORG_A);
    const installed = await installFor(ALICE, 'a1');
    expect(installed.organization_id).toBeNull();

    await expect(revoke(CAROL, installed.app_id, h.adapters)).rejects.toThrow(NotFoundError);
  });

  it.each(['nope', 'A-UPPER', '12345', ''])('answers 404 for an unknown or malformed id %j', async appId => {
    await expect(revoke(ALICE, appId, h.adapters)).rejects.toThrow(NotFoundError);
  });

  it('works while the organization setting is off, revoking the disabled install', async () => {
    h.joinOrg(ALICE, ORG_A);
    const installed = await installFor(ALICE, 'a1');
    h.setOrgSetting(ORG_A, false);
    await list(ALICE, { limit: 10 }, h.adapters);
    expect((await h.installedApps.findByAppId(installed.app_id))?.status.state).toBe('disabled');

    await expect(revoke(ALICE, installed.app_id, h.adapters)).resolves.toMatchObject({
      status: { state: 'revoked', reason: 'user_request' },
    });
  });

  it('keeps the record, so every device still sees it in the list', async () => {
    const installed = await installFor(ALICE, 'a1');
    await revoke(ALICE, installed.app_id, h.adapters);

    const page = await list(ALICE, { limit: 10 }, h.adapters);
    expect(page.items.map(item => [item.app_id, item.status.state])).toEqual([[installed.app_id, 'revoked']]);
  });
});
