import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ verifyOrgPermission: vi.fn(), verifyOrgAdminRead: vi.fn() }));

vi.mock('../utils/orgAccess', () => ({
  verifyOrgPermission: h.verifyOrgPermission,
  verifyOrgAdminRead: h.verifyOrgAdminRead,
}));

import {
  authorizeLakeConnectorAccess,
  authorizeLakeConnectorRead,
  connectingUserCanStillManage,
} from './authorizeLakeConnectorAccess';
import { NotFoundError } from '../utils/errors';

const member = { id: 'u1', isAdmin: false };

beforeEach(() => {
  vi.clearAllMocks();
  h.verifyOrgPermission.mockResolvedValue({});
  h.verifyOrgAdminRead.mockResolvedValue({ org: {}, canManage: true });
});

describe('authorizeLakeConnectorAccess', () => {
  it('gates an org lake on org owner/manager and returns the org owner', async () => {
    const owner = await authorizeLakeConnectorAccess(member, { organizationId: 'org1', createdByUserId: 'someone' });

    expect(h.verifyOrgPermission).toHaveBeenCalledWith(member, 'org1', 'manageContent');
    expect(owner).toEqual({ kind: 'organization', organizationId: 'org1' });
  });

  it('propagates an org refusal', async () => {
    h.verifyOrgPermission.mockRejectedValue(new NotFoundError('Organization not found'));

    await expect(
      authorizeLakeConnectorAccess(member, { organizationId: 'org1', createdByUserId: 'u1' })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each([null, '', undefined])('admits the creator of a personal lake (organizationId %j)', async organizationId => {
    const owner = await authorizeLakeConnectorAccess(member, { organizationId, createdByUserId: 'u1' });

    expect(owner).toEqual({ kind: 'user', userId: 'u1' });
    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
  });

  it('refuses anyone else on a personal lake - a platform admin included - as a 404', async () => {
    const lake = { organizationId: null, createdByUserId: 'owner' };

    await expect(authorizeLakeConnectorAccess(member, lake)).rejects.toBeInstanceOf(NotFoundError);
    await expect(authorizeLakeConnectorAccess({ id: 'admin', isAdmin: true }, lake)).rejects.toBeInstanceOf(
      NotFoundError
    );
  });
});

describe('authorizeLakeConnectorAccess - platform lakes', () => {
  const platformLake = { organizationId: 'org1', createdByUserId: 'u1', ownerKind: 'platform' as const };

  it('refuses everyone as a 404 - the creator and a platform admin included', async () => {
    await expect(authorizeLakeConnectorAccess(member, platformLake)).rejects.toBeInstanceOf(NotFoundError);
    await expect(authorizeLakeConnectorAccess({ id: 'admin', isAdmin: true }, platformLake)).rejects.toBeInstanceOf(
      NotFoundError
    );
    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
  });

  it('leaves a personal lake unchanged', async () => {
    const owner = await authorizeLakeConnectorAccess(member, { organizationId: null, createdByUserId: 'u1' });
    expect(owner).toEqual({ kind: 'user', userId: 'u1' });
  });

  it('tells a sync worker the connecting user can no longer manage it', async () => {
    expect(await connectingUserCanStillManage(member, platformLake)).toBe(false);
  });
});

describe('authorizeLakeConnectorRead', () => {
  it('gates an org lake on the read tier, never the write tier, and reports whether the caller can manage', async () => {
    h.verifyOrgAdminRead.mockResolvedValue({ org: {}, canManage: false });

    const result = await authorizeLakeConnectorRead(member, { organizationId: 'org1', createdByUserId: 'someone' });

    expect(h.verifyOrgAdminRead).toHaveBeenCalledWith(member, 'org1');
    expect(h.verifyOrgPermission).not.toHaveBeenCalled();
    expect(result).toEqual({ owner: { kind: 'organization', organizationId: 'org1' }, canManage: false });
  });

  it('propagates an org refusal', async () => {
    h.verifyOrgAdminRead.mockRejectedValue(new NotFoundError('Organization not found'));

    await expect(
      authorizeLakeConnectorRead(member, { organizationId: 'org1', createdByUserId: 'u1' })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('admits the creator of a personal lake as a manager', async () => {
    const result = await authorizeLakeConnectorRead(member, { organizationId: null, createdByUserId: 'u1' });

    expect(result).toEqual({ owner: { kind: 'user', userId: 'u1' }, canManage: true });
    expect(h.verifyOrgAdminRead).not.toHaveBeenCalled();
  });

  it('refuses anyone else on a personal lake - a platform admin included - as a 404', async () => {
    const lake = { organizationId: null, createdByUserId: 'owner' };

    await expect(authorizeLakeConnectorRead(member, lake)).rejects.toBeInstanceOf(NotFoundError);
    await expect(authorizeLakeConnectorRead({ id: 'admin', isAdmin: true }, lake)).rejects.toBeInstanceOf(
      NotFoundError
    );
  });
});

// authorizeLakeConnectorRead restates the personal-lake creator check; this pins the two gates together.
describe('personal-lake parity between the write and read gates', () => {
  it.each([
    { who: 'the creator', user: member, admitted: true },
    { who: 'another user', user: { id: 'other', isAdmin: false }, admitted: false },
    { who: 'a platform admin', user: { id: 'admin', isAdmin: true }, admitted: false },
  ])('treats $who the same on both gates', async ({ user, admitted }) => {
    const lake = { organizationId: null, createdByUserId: 'u1' };
    const writeAdmits = await authorizeLakeConnectorAccess(user, lake).then(
      () => true,
      () => false
    );
    const readManages = await authorizeLakeConnectorRead(user, lake).then(
      result => result.canManage,
      () => false
    );
    expect(writeAdmits).toBe(admitted);
    expect(readManages).toBe(admitted);
  });
});

describe('connectingUserCanStillManage', () => {
  const orgLake = { organizationId: 'org1', createdByUserId: 'someone' };

  it('is true while the user still passes the connect door', async () => {
    await expect(connectingUserCanStillManage(member, orgLake)).resolves.toBe(true);
  });

  it('is false once the org refuses them', async () => {
    h.verifyOrgPermission.mockRejectedValue(new NotFoundError('Organization not found'));
    await expect(connectingUserCanStillManage(member, orgLake)).resolves.toBe(false);
  });

  it('is false for a personal lake the user did not create', async () => {
    await expect(connectingUserCanStillManage(member, { createdByUserId: 'u2' })).resolves.toBe(false);
  });

  it('rethrows a failure that is not a refusal, so the message is retried', async () => {
    h.verifyOrgPermission.mockRejectedValue(new Error('connection reset'));
    await expect(connectingUserCanStillManage(member, orgLake)).rejects.toThrow('connection reset');
  });
});
