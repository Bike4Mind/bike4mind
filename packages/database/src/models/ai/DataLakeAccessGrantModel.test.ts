import { describe, it, expect, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import type { IDataLakeAccessGrant } from '@bike4mind/common';
import {
  dataLakeAccessGrantRepository as repo,
  DataLakeAccessGrantModel,
  buildActiveGrantFilter,
} from './DataLakeAccessGrantModel';
import { setupMongoTest } from '../../__test__/utils';
import { dataLakeRepository } from './DataLakeModel';

const grant = (overrides: Partial<IDataLakeAccessGrant> = {}): IDataLakeAccessGrant => ({
  dataLakeId: 'lake-1',
  principalType: 'user',
  principalId: 'alice',
  role: 'reader',
  grantedByUserId: 'owner',
  ...overrides,
});

describe('buildActiveGrantFilter - the shared expiry predicate', () => {
  it('is empty when no asOf is given (lapsed grants are included)', () => {
    expect(buildActiveGrantFilter()).toEqual({});
  });

  it('admits never-expiring OR not-yet-expired grants at asOf', () => {
    const asOf = new Date('2026-06-01T00:00:00Z');
    expect(buildActiveGrantFilter(asOf)).toEqual({
      $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: asOf } }],
    });
  });
});

describe('DataLakeAccessGrantRepository', () => {
  setupMongoTest();
  // setupMongoTest's beforeEach dropDatabase()s (indexes included), and this model is not in its
  // one-time ensureIndexes list - rebuild the unique index per test so the collision case is real.
  beforeEach(async () => {
    await DataLakeAccessGrantModel.ensureIndexes();
  });

  it('upsert creates one row, then updates it in place on the (lake, principal) key', async () => {
    const created = await repo.upsertGrant(grant({ role: 'reader' }));
    expect(created.role).toBe('reader');
    expect(created.createdAt).toBeInstanceOf(Date);

    const updated = await repo.upsertGrant(grant({ role: 'curator', grantedByUserId: 'someone-else' }));
    expect(updated.id).toBe(created.id); // same row, not a second grant
    expect(updated.role).toBe('curator');
    expect(updated.grantedByUserId).toBe('someone-else');

    const all = await repo.listByLake('lake-1');
    expect(all).toHaveLength(1);
  });

  it('createdAt (granted-at) is preserved across a role change; updatedAt advances', async () => {
    const created = await repo.upsertGrant(grant({ role: 'reader' }));
    const updated = await repo.upsertGrant(grant({ role: 'owner' }));
    expect(updated.createdAt.getTime()).toBe(created.createdAt.getTime());
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
  });

  it('enforces one grant per principal per lake via the unique index', async () => {
    await repo.upsertGrant(grant());
    // A raw create bypassing upsert must collide on the unique key.
    await expect(DataLakeAccessGrantModel.create(grant() as unknown as Record<string, unknown>)).rejects.toThrow(
      /duplicate key|E11000/i
    );
  });

  it('distinguishes principals that share an id but differ in type', async () => {
    await repo.upsertGrant(grant({ principalType: 'user', principalId: 'shared', role: 'reader' }));
    await repo.upsertGrant(grant({ principalType: 'organization', principalId: 'shared', role: 'curator' }));

    const user = await repo.findGrant('lake-1', 'user', 'shared');
    const org = await repo.findGrant('lake-1', 'organization', 'shared');
    expect(user?.role).toBe('reader');
    expect(org?.role).toBe('curator');
  });

  it('listByPrincipal returns a principal grants across lakes', async () => {
    await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalId: 'alice' }));
    await repo.upsertGrant(grant({ dataLakeId: 'lake-2', principalId: 'alice' }));
    await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalId: 'bob' }));

    const aliceLakes = (await repo.listByPrincipal('user', 'alice')).map(g => g.dataLakeId).sort();
    expect(aliceLakes).toEqual(['lake-1', 'lake-2']);
  });

  describe('listActiveByLakes - batched per-lake read for list-label resolution', () => {
    it('returns grants for the given lakes in one call, and nothing for lakes not asked for', async () => {
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalId: 'alice' }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-2', principalId: 'bob' }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-3', principalId: 'carol' }));

      const rows = await repo.listActiveByLakes(['lake-1', 'lake-2']);
      expect(rows.map(r => r.dataLakeId).sort()).toEqual(['lake-1', 'lake-2']);
    });

    it('returns [] without querying for an empty id list', async () => {
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1' }));
      expect(await repo.listActiveByLakes([])).toEqual([]);
    });

    it('drops grants expired by activeAsOf', async () => {
      const asOf = new Date('2026-06-01T00:00:00Z');
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalId: 'live', expiresAt: null }));
      await repo.upsertGrant(
        grant({ dataLakeId: 'lake-1', principalId: 'lapsed', expiresAt: new Date('2026-01-01T00:00:00Z') })
      );
      const live = (await repo.listActiveByLakes(['lake-1'], { activeAsOf: asOf })).map(g => g.principalId);
      expect(live).toEqual(['live']);
    });
  });

  describe('expiry filtering (activeAsOf)', () => {
    const asOf = new Date('2026-06-01T00:00:00Z');
    const past = new Date('2026-01-01T00:00:00Z');
    const future = new Date('2026-12-01T00:00:00Z');

    it('drops expired grants but keeps never-expiring and future-dated ones', async () => {
      await repo.upsertGrant(grant({ principalId: 'never' })); // no expiresAt
      await repo.upsertGrant(grant({ principalId: 'future', expiresAt: future }));
      await repo.upsertGrant(grant({ principalId: 'lapsed', expiresAt: past }));

      const active = (await repo.listByLake('lake-1', { activeAsOf: asOf })).map(g => g.principalId).sort();
      expect(active).toEqual(['future', 'never']);

      // Without activeAsOf, the lapsed grant is still visible (audit / membership view).
      const everything = await repo.listByLake('lake-1');
      expect(everything).toHaveLength(3);
    });

    it('applies the same expiry rule to listByPrincipal', async () => {
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalId: 'carol', expiresAt: past }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-2', principalId: 'carol', expiresAt: future }));

      const active = await repo.listByPrincipal('user', 'carol', { activeAsOf: asOf });
      expect(active.map(g => g.dataLakeId)).toEqual(['lake-2']);
    });

    it('treats a grant expiring exactly at asOf as expired (strict >)', async () => {
      await repo.upsertGrant(grant({ principalId: 'edge', expiresAt: asOf }));
      const active = await repo.listByLake('lake-1', { activeAsOf: asOf });
      expect(active).toHaveLength(0);
    });
  });

  describe('clearing and updating expiry through upsert', () => {
    it('leaves an existing expiry untouched when expiresAt is omitted', async () => {
      const future = new Date('2026-12-01T00:00:00Z');
      await repo.upsertGrant(grant({ expiresAt: future }));
      await repo.upsertGrant(grant({ role: 'curator' })); // no expiresAt in the payload
      const found = await repo.findGrant('lake-1', 'user', 'alice');
      expect(found?.role).toBe('curator');
      expect(found?.expiresAt?.getTime()).toBe(future.getTime());
    });

    it('clears the expiry when expiresAt is explicitly null', async () => {
      await repo.upsertGrant(grant({ expiresAt: new Date('2026-12-01T00:00:00Z') }));
      await repo.upsertGrant(grant({ expiresAt: null }));
      const found = await repo.findGrant('lake-1', 'user', 'alice');
      expect(found?.expiresAt ?? null).toBeNull();
    });
  });

  describe('revocation', () => {
    it('removeGrant deletes a single principal grant and reports it', async () => {
      await repo.upsertGrant(grant({ principalId: 'alice' }));
      await repo.upsertGrant(grant({ principalId: 'bob' }));

      expect(await repo.removeGrant('lake-1', 'user', 'alice')).toBe(true);
      expect(await repo.removeGrant('lake-1', 'user', 'alice')).toBe(false); // already gone
      expect((await repo.listByLake('lake-1')).map(g => g.principalId)).toEqual(['bob']);
    });

    it('removeAllForLake cascades every grant on the lake and leaves others alone', async () => {
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalId: 'alice' }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalId: 'bob' }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-2', principalId: 'alice' }));

      expect(await repo.removeAllForLake('lake-1')).toBe(2);
      expect(await repo.listByLake('lake-1')).toHaveLength(0);
      expect(await repo.listByLake('lake-2')).toHaveLength(1);
    });

    it('removeAllForPrincipal removes every grant of that principal across lakes and leaves others', async () => {
      const space = { principalType: 'space' as const, principalId: 's1' };
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', ...space }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-2', ...space }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalType: 'space', principalId: 's2' }));
      await repo.upsertGrant(grant({ dataLakeId: 'lake-1', principalType: 'user', principalId: 's1' }));

      expect(await repo.removeAllForPrincipal('space', 's1')).toBe(2);
      expect(await repo.removeAllForPrincipal('space', 's1')).toBe(0);
      expect((await repo.listByLake('lake-1')).map(g => `${g.principalType}:${g.principalId}`).sort()).toEqual([
        'space:s2',
        'user:s1',
      ]);
      expect(await repo.listByLake('lake-2')).toHaveLength(0);
    });
  });
});

describe('DataLakeAccessGrantRepository.listSpaceReaderLakes', () => {
  setupMongoTest();
  beforeEach(async () => {
    await DataLakeAccessGrantModel.ensureIndexes();
  });

  const makeLake = (slug: string, organizationId?: string) =>
    dataLakeRepository.create({
      name: slug,
      slug,
      fileTagPrefix: `${slug}:`,
      datalakeTag: `datalake:${slug}`,
      createdByUserId: 'owner',
      status: 'active',
      ...(organizationId ? { organizationId } : {}),
    } as Parameters<typeof dataLakeRepository.create>[0]);

  const spaceGrant = (dataLakeId: string, over: Partial<IDataLakeAccessGrant> = {}) =>
    repo.upsertGrant(grant({ dataLakeId, principalType: 'space', principalId: 's1', ...over }));

  it('returns personal and org lakes with the right org', async () => {
    const orgId = new mongoose.Types.ObjectId().toString();
    const personal = await makeLake('personal');
    const orgLake = await makeLake('org-lake', orgId);
    await spaceGrant(personal.id);
    await spaceGrant(orgLake.id);

    const res = await repo.listSpaceReaderLakes(['s1']);

    expect(res).toHaveLength(2);
    expect(res).toEqual(
      expect.arrayContaining([
        { dataLakeId: personal.id, lakeOrganizationId: null, spaceIds: ['s1'] },
        { dataLakeId: orgLake.id, lakeOrganizationId: orgId, spaceIds: ['s1'] },
      ])
    );
  });

  it('excludes curator rows, expired rows and other Spaces', async () => {
    const reader = await makeLake('reader-lake');
    const curator = await makeLake('curator-lake');
    const expired = await makeLake('expired-lake');
    const other = await makeLake('other-lake');
    await spaceGrant(reader.id);
    await spaceGrant(curator.id, { role: 'curator' });
    await spaceGrant(expired.id, { expiresAt: new Date('2020-01-01T00:00:00Z') });
    await spaceGrant(other.id, { principalId: 's2' });

    const res = await repo.listSpaceReaderLakes(['s1'], { activeAsOf: new Date('2026-06-01T00:00:00Z') });

    expect(res).toEqual([{ dataLakeId: reader.id, lakeOrganizationId: null, spaceIds: ['s1'] }]);
  });

  it('collapses two Spaces granting one lake into a row listing both, and omits Spaces not asked for', async () => {
    const lake = await makeLake('shared-lake');
    await spaceGrant(lake.id, { principalId: 's1' });
    await spaceGrant(lake.id, { principalId: 's2' });
    await spaceGrant(lake.id, { principalId: 's3' });

    const res = await repo.listSpaceReaderLakes(['s1', 's2']);

    expect(res).toHaveLength(1);
    expect(res[0].dataLakeId).toBe(lake.id);
    expect([...res[0].spaceIds].sort()).toEqual(['s1', 's2']);
  });

  it('returns nothing for an empty Space list', async () => {
    expect(await repo.listSpaceReaderLakes([])).toEqual([]);
  });
});
