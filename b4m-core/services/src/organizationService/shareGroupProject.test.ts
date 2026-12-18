import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IUserDocument } from '@bike4mind/common';
import { shareGroupProject } from './shareGroupProject';

const org = {
  id: 'org1',
  userId: 'owner1',
  adminUserIds: ['mgr'],
  users: [{ userId: 'mgr', permissions: ['read'] }],
};

const makeDb = () => ({
  organizations: { findById: vi.fn().mockResolvedValue(org) },
  groups: { findById: vi.fn().mockResolvedValue({ id: 'g1', organizationId: 'org1' }) },
  projects: { setOwnedGroupReadAccess: vi.fn().mockResolvedValue(true) },
});

let db: ReturnType<typeof makeDb>;
beforeEach(() => {
  db = makeDb();
});

const share = (actor: Record<string, unknown>) =>
  shareGroupProject(
    actor as unknown as IUserDocument,
    { organizationId: 'org1', groupId: 'g1', projectId: 'p1', enabled: true },
    { db } as unknown as Parameters<typeof shareGroupProject>[2]
  );

describe('shareGroupProject', () => {
  it('refuses an orgs:manage delegate and shares nothing', async () => {
    await expect(share({ id: 'delegate', isAdmin: false, adminPermissions: ['orgs:manage'] })).rejects.toMatchObject({
      name: 'ForbiddenError',
    });
    expect(db.projects.setOwnedGroupReadAccess).not.toHaveBeenCalled();
  });

  it('refuses a plain member', async () => {
    await expect(share({ id: 'nobody', isAdmin: false })).rejects.toMatchObject({ name: 'ForbiddenError' });
    expect(db.projects.setOwnedGroupReadAccess).not.toHaveBeenCalled();
  });

  it('lets an appointed manager share the project', async () => {
    await share({ id: 'mgr', isAdmin: false });
    expect(db.projects.setOwnedGroupReadAccess).toHaveBeenCalledWith('p1', 'mgr', 'g1', true);
  });

  it('lets a full administrator share the project', async () => {
    await share({ id: 'root', isAdmin: true });
    expect(db.projects.setOwnedGroupReadAccess).toHaveBeenCalledWith('p1', 'root', 'g1', true);
  });
});
