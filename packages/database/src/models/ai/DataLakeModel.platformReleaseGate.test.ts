import { describe, it, expect } from 'vitest';
import type { AccessContext, IDataLake } from '@bike4mind/common';
import { dataLakeRepository } from './DataLakeModel';
import { setupMongoTest } from '../../__test__/utils';

/**
 * A platform lake is Private until `releasedAt` is set: a tag, an entitlement, isPublic or org
 * membership reaches it only after release. Explicit grants and the creator/manage arm are the
 * only way in before. Pinned against real Mongo across every shared read builder.
 */

const ctx = (userId: string, over: Partial<AccessContext> = {}): AccessContext => ({
  userId,
  isAdmin: false,
  userTags: [],
  organizationIds: [],
  entitlementKeys: [],
  administeredOrgIds: [],
  ...over,
});

const lake = (slug: string, over: Record<string, unknown> = {}): Omit<IDataLake, 'id'> =>
  ({
    slug,
    name: slug,
    fileTagPrefix: `${slug}:`,
    datalakeTag: `datalake:${slug}`,
    createdByUserId: 'creator',
    status: 'active',
    ...over,
  }) as Omit<IDataLake, 'id'>;

const PLATFORM = { ownerKind: 'platform' };
const RELEASED = new Date('2026-01-01T00:00:00Z');

const retrieved = async (
  tags: string[],
  keys: string[],
  userId = 'reader',
  opts?: Parameters<typeof dataLakeRepository.findActiveByUserTagsAndEntitlements>[4]
) =>
  (await dataLakeRepository.findActiveByUserTagsAndEntitlements(tags, keys, [], userId, opts)).map(l => l.slug).sort();

const accessible = async (c: AccessContext, opts?: Parameters<typeof dataLakeRepository.findAccessible>[1]) =>
  (await dataLakeRepository.findAccessible(c, opts)).map(l => l.slug).sort();

const discovered = async (c: AccessContext, opts?: Parameters<typeof dataLakeRepository.findPublicLakes>[1]) =>
  (await dataLakeRepository.findPublicLakes(c, opts)).lakes.map(l => l.slug).sort();

describe('unreleased platform lake read gate', () => {
  setupMongoTest();

  describe.each([
    ['tag', { requiredUserTag: 'clinician' }, ['clinician'], [] as string[]],
    ['entitlement', { requiredEntitlement: 'optihashi:pro' }, [] as string[], ['optihashi:pro']],
  ])('gated by %s', (_label, gate, tags, keys) => {
    it('retrieval: holder is blocked before release, allowed after', async () => {
      const created = await dataLakeRepository.create(lake('gated', { ...PLATFORM, ...gate }));
      expect(await retrieved(tags, keys)).toEqual([]);

      await dataLakeRepository.update({ id: created.id, releasedAt: RELEASED });
      expect(await retrieved(tags, keys)).toEqual(['gated']);
    });

    it('findAccessible: holder is blocked before release, allowed after', async () => {
      const created = await dataLakeRepository.create(lake('gated', { ...PLATFORM, ...gate }));
      expect(await accessible(ctx('reader', { userTags: tags, entitlementKeys: keys }))).toEqual([]);

      await dataLakeRepository.update({ id: created.id, releasedAt: RELEASED });
      expect(await accessible(ctx('reader', { userTags: tags, entitlementKeys: keys }))).toEqual(['gated']);
    });
  });

  it('a released platform lake and a lake with no ownerKind are unaffected', async () => {
    await dataLakeRepository.create(
      lake('released', { ...PLATFORM, releasedAt: RELEASED, requiredUserTag: 'clinician' })
    );
    await dataLakeRepository.create(lake('legacy', { requiredUserTag: 'clinician' }));

    expect(await retrieved(['clinician'], [])).toEqual(['legacy', 'released']);
  });

  it('findPublicLakes: an unreleased public platform lake is hidden until release', async () => {
    const created = await dataLakeRepository.create(lake('open', { ...PLATFORM, isPublic: true }));
    expect(await discovered(ctx('reader'))).toEqual([]);
    expect(await accessible(ctx('reader'))).toEqual([]);
    expect(await retrieved([], [])).toEqual([]);

    await dataLakeRepository.update({ id: created.id, releasedAt: RELEASED });
    expect(await discovered(ctx('reader'))).toEqual(['open']);
    expect(await accessible(ctx('reader'))).toEqual(['open']);
    expect(await retrieved([], [])).toEqual(['open']);
  });

  it('findPublicLakes: a gate holder does not get the lake before release', async () => {
    await dataLakeRepository.create(lake('open-gated', { ...PLATFORM, isPublic: true, requiredUserTag: 'clinician' }));
    expect(await discovered(ctx('reader', { userTags: ['clinician'] }))).toEqual([]);
  });

  it('explicit grants still reach an unreleased platform lake', async () => {
    const created = await dataLakeRepository.create(lake('private', { ...PLATFORM, requiredUserTag: 'clinician' }));

    expect(await retrieved(['clinician'], [], 'reader', { grantedLakeIds: [created.id] })).toEqual(['private']);
    expect(await accessible(ctx('reader'), { grantedLakeIds: [created.id] })).toEqual(['private']);
  });

  it('the platform admin bypass still lists it', async () => {
    await dataLakeRepository.create(lake('private', { ...PLATFORM, requiredUserTag: 'clinician' }));
    expect(await accessible(ctx('admin', { isAdmin: true }))).toEqual(['private']);
  });

  it('countGateExcludedLakes does not count an unreleased platform lake, in either mode', async () => {
    await dataLakeRepository.create(
      lake('hidden', { ...PLATFORM, isPublic: true, requiredUserTag: 'clinician', datalakeTag: 'datalake:hidden' })
    );
    await dataLakeRepository.create(
      lake('shown', { isPublic: true, requiredUserTag: 'clinician', datalakeTag: 'datalake:shown' })
    );

    expect(await dataLakeRepository.countGateExcludedLakes([], [], [], 'reader')).toBe(1);
    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], [], 'reader', {
        restrictToTags: ['datalake:hidden'],
        callerMaySeeAllLakes: true,
      })
    ).toBe(0);
    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], [], 'reader', {
        restrictToTags: ['datalake:shown'],
        callerMaySeeAllLakes: true,
      })
    ).toBe(1);
  });
});
