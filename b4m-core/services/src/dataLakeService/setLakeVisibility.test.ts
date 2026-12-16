import { describe, it, expect, vi } from 'vitest';
import { DATA_LAKES, type IDataLakeDocument } from '@bike4mind/common';
import { setLakeVisibility } from './setLakeVisibility';

const REGISTRY_KEY = DATA_LAKES[0].id;

const lake = (overrides: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
  ({
    id: 'lake1',
    name: 'Lake',
    slug: 'lake',
    fileTagPrefix: 'lk:',
    datalakeTag: 'datalake:orgA:lake',
    createdByUserId: 'owner',
    status: 'active',
    organizationId: 'orgA',
    ...overrides,
  }) as IDataLakeDocument;

const makeDb = (existing: IDataLakeDocument) => ({
  dataLakes: {
    findById: vi.fn().mockResolvedValue(existing),
    find: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockImplementation(async (d: Partial<IDataLakeDocument>) => ({ ...existing, ...d })),
  },
  dataLakeAccessGrants: { listByLake: vi.fn().mockResolvedValue([]) },
  orgGoogleDriveConnections: { findByDataLakeIdAny: vi.fn().mockResolvedValue(null) },
  orgGitHubLakeConnections: { findByDataLakeIdAny: vi.fn().mockResolvedValue(null) },
  lakeConfigChangeEvents: { create: vi.fn().mockResolvedValue({}) },
});

const owner = { userId: 'owner', isAdmin: false, organizationId: 'orgA' };

describe('setLakeVisibility - registry lake keys stay org-scoped', () => {
  it.each(['private', 'public'] as const)(
    'refuses moving an org lake holding a registry key to %s',
    async visibility => {
      const db = makeDb(lake({ slug: REGISTRY_KEY, datalakeTag: `datalake:orgA:${REGISTRY_KEY}` }));
      await expect(setLakeVisibility(owner, 'lake1', visibility, { db } as never)).rejects.toThrow(
        /reserved by a built-in knowledge base/
      );
      expect(db.dataLakes.update).not.toHaveBeenCalled();
    }
  );

  it('still moves an org lake with an ordinary slug out of the org', async () => {
    const db = makeDb(lake());
    await setLakeVisibility(owner, 'lake1', 'private', { db } as never);
    expect(db.dataLakes.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'lake1', organizationId: null }));
  });

  it('still lets an org-less lake holding a registry key move into an org', async () => {
    const db = makeDb(
      lake({ slug: REGISTRY_KEY, organizationId: undefined, datalakeTag: `datalake:orgB:${REGISTRY_KEY}` })
    );
    await setLakeVisibility(owner, 'lake1', 'organization', { db } as never);
    expect(db.dataLakes.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'lake1', organizationId: 'orgA' }));
  });
});

describe('setLakeVisibility - platform lakes carry no organization', () => {
  it('refuses organization visibility, even for an admin', async () => {
    const db = makeDb(lake({ ownerKind: 'platform', organizationId: undefined }));
    await expect(
      setLakeVisibility({ userId: 'admin', isAdmin: true, organizationId: 'orgA' }, 'lake1', 'organization', {
        db,
      } as never)
    ).rejects.toThrow(/belongs to no organization/);
    expect(db.dataLakes.update).not.toHaveBeenCalled();
  });
});

describe('setLakeVisibility - Space shares keep an org lake in its org', () => {
  const spaceGrant = {
    dataLakeId: 'lake1',
    principalType: 'space',
    principalId: 's1',
    role: 'reader',
    grantedByUserId: 'owner',
  };
  const withSpaceShare = (existing: IDataLakeDocument) => {
    const db = makeDb(existing);
    db.dataLakeAccessGrants.listByLake.mockResolvedValue([spaceGrant]);
    return db;
  };

  it('refuses making an org lake with a Space share private', async () => {
    const db = withSpaceShare(lake());
    await expect(setLakeVisibility(owner, 'lake1', 'private', { db } as never)).rejects.toThrow(
      /Remove the Space shares/
    );
    expect(db.dataLakes.update).not.toHaveBeenCalled();
  });

  it('refuses moving an org lake with a Space share into another org', async () => {
    const db = withSpaceShare(lake());
    await expect(
      setLakeVisibility({ ...owner, organizationId: 'orgB' }, 'lake1', 'organization', { db } as never)
    ).rejects.toThrow(/Remove the Space shares/);
    expect(db.dataLakes.update).not.toHaveBeenCalled();
  });

  it('still lets a personal lake with a Space share move into an org', async () => {
    const db = withSpaceShare(lake({ organizationId: undefined, datalakeTag: 'datalake:lake' }));
    await setLakeVisibility(owner, 'lake1', 'organization', { db } as never);
    expect(db.dataLakes.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'lake1', organizationId: 'orgA' }));
  });
});
