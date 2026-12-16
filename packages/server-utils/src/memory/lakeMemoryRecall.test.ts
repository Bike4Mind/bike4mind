import { beforeEach, describe, expect, it, vi } from 'vitest';

const findByDatalakeTag = vi.fn();
const findMembershipOrgIds = vi.fn(async () => ['org-1']);
const recallLakeMemoryMock = vi.fn(async () => []);

vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({
  dataLakeRepository: { findByDatalakeTag: (...args: unknown[]) => findByDatalakeTag(...args) },
}));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ fabFileRepository: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: {
    findMembershipOrgIds: (...args: unknown[]) => findMembershipOrgIds(...(args as [])),
    findIdsWithAdminRights: async () => [],
  },
}));
const findUser = vi.fn();
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: { findById: (...args: unknown[]) => findUser(...args) },
}));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({
  dataLakeAccessGrantRepository: { listByLake: vi.fn(async () => []) },
}));
vi.mock('../entitlements/index', () => ({
  getUserEntitlements: vi.fn(async () => []),
  toEntitlementUser: (user: unknown) => user,
}));
vi.mock('../embeddings/effectiveEmbeddingModel', () => ({
  resolveEffectiveEmbeddingModel: async () => 'text-embedding-3-small',
}));
vi.mock('./recallLakeMemory', () => ({
  recallLakeMemory: (...args: unknown[]) => recallLakeMemoryMock(...(args as [])),
}));

import { PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import { recallLakeMemoryForSession } from './lakeMemoryRecall';

describe('recallLakeMemoryForSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recallLakeMemoryMock.mockResolvedValue([]);
    findByDatalakeTag.mockResolvedValue({
      createdByUserId: 'owner-1',
      status: 'active',
      lakeMemoryEnabled: true,
    });
  });

  /**
   * The one assertion that pins the FIX rather than the seam. `recallLakeMemory` still accepts a
   * `resolveSourceDates` injection and its own tests still exercise the fold, so every test on that
   * side would keep passing if this wiring handed it a resolver again - and the only resolver
   * available answers with the FabFile's upload time. Assert the absence here, at the one call site
   * that decides what production does.
   */
  it('wires no source-dates resolver, so recalled beliefs carry no date', async () => {
    await recallLakeMemoryForSession({
      userId: 'u1',
      query: 'pto policy',
      dataLakeTags: ['datalake:hr'],
      trustedLakesOnly: false,
      k: 5,
    });

    expect(recallLakeMemoryMock).toHaveBeenCalledTimes(1);
    const opts = (recallLakeMemoryMock.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(opts).not.toHaveProperty('resolveSourceDates');
    // The reachability resolver IS still wired - without this, the assertion above would also pass
    // on a call that had quietly stopped injecting anything at all.
    expect(typeof opts.resolveReachableSources).toBe('function');
  });

  describe('trustedLakesOnly', () => {
    const lakes: Record<string, Record<string, unknown>> = {
      'datalake:own': { createdByUserId: 'u1', status: 'active', lakeMemoryEnabled: true },
      'datalake:org': { createdByUserId: 'other', organizationId: 'org-1', status: 'active', lakeMemoryEnabled: true },
      'datalake:public': {
        createdByUserId: 'stranger',
        organizationId: 'org-9',
        status: 'active',
        lakeMemoryEnabled: true,
      },
    };
    const recalledTags = () =>
      ((recallLakeMemoryMock.mock.calls[0] as unknown[])[0] as { lakes: { datalakeTag: string }[] }).lakes.map(
        lake => lake.datalakeTag
      );

    beforeEach(() => {
      findByDatalakeTag.mockImplementation(async (tag: string) => lakes[tag] ?? null);
    });

    it("keeps the user's own and org lakes and drops a lake reached only by read access", async () => {
      await recallLakeMemoryForSession({
        userId: 'u1',
        query: 'q',
        dataLakeTags: Object.keys(lakes),
        trustedLakesOnly: true,
        k: 5,
      });
      expect(findMembershipOrgIds).toHaveBeenCalledWith('u1');
      expect(recalledTags()).toEqual(['datalake:own', 'datalake:org']);
    });

    it('keeps every readable lake the session named', async () => {
      await recallLakeMemoryForSession({
        userId: 'u1',
        query: 'q',
        dataLakeTags: Object.keys(lakes),
        trustedLakesOnly: false,
        k: 5,
      });
      expect(findMembershipOrgIds).not.toHaveBeenCalled();
      expect(recalledTags()).toEqual(Object.keys(lakes));
    });
  });

  describe('a platform lake', () => {
    const platformLake = {
      id: 'lake-p',
      createdByUserId: 'creator-1',
      ownerKind: 'platform',
      releasedAt: new Date('2026-01-01'),
      requiredUserTag: 'researcher',
      // Released, so the tag gate applies: an unreleased platform lake reaches no reader through a tag.
      releasedAt: new Date('2026-01-01T00:00:00Z'),
      status: 'active',
      lakeMemoryEnabled: true,
    };
    const recalled = () => ((recallLakeMemoryMock.mock.calls[0] as unknown[])[0] as { lakes: unknown[] }).lakes;

    beforeEach(() => {
      findByDatalakeTag.mockResolvedValue(platformLake);
    });

    it('recalls under the platform principal when the session named it and the user can read it', async () => {
      findUser.mockResolvedValue({ id: 'u1', tags: ['researcher'], isAdmin: false });
      await recallLakeMemoryForSession({
        userId: 'u1',
        query: 'q',
        dataLakeTags: ['datalake:p'],
        trustedLakesOnly: false,
        k: 5,
      });
      expect(recalled()).toEqual([{ datalakeTag: 'datalake:p', ownerUserId: PLATFORM_LAKES_SYSTEM_USER_ID }]);
    });

    it('drops an unreleased platform lake even for a user the gate would admit', async () => {
      findByDatalakeTag.mockResolvedValue({ ...platformLake, releasedAt: undefined });
      findUser.mockResolvedValue({ id: 'u1', tags: ['researcher'], isAdmin: false });
      await recallLakeMemoryForSession({
        userId: 'u1',
        query: 'q',
        dataLakeTags: ['datalake:p'],
        trustedLakesOnly: false,
        k: 5,
      });
      expect(recallLakeMemoryMock).not.toHaveBeenCalled();
    });

    it('never recalls ambiently, even for a reader', async () => {
      findUser.mockResolvedValue({ id: 'u1', tags: ['researcher'], isAdmin: false });
      await recallLakeMemoryForSession({
        userId: 'u1',
        query: 'q',
        dataLakeTags: ['datalake:p'],
        trustedLakesOnly: true,
        k: 5,
      });
      expect(recallLakeMemoryMock).not.toHaveBeenCalled();
    });

    it('skips a platform lake whose access check throws and still recalls the others', async () => {
      findUser.mockRejectedValue(new Error('db down'));
      findByDatalakeTag.mockImplementation(async (tag: string) =>
        tag === 'datalake:p' ? platformLake : { createdByUserId: 'u1', status: 'active', lakeMemoryEnabled: true }
      );
      await recallLakeMemoryForSession({
        userId: 'u1',
        query: 'q',
        dataLakeTags: ['datalake:p', 'datalake:own'],
        trustedLakesOnly: false,
        k: 5,
      });
      expect(recalled()).toEqual([{ datalakeTag: 'datalake:own', ownerUserId: 'u1' }]);
    });

    it('drops a lake the user cannot read, whoever created it', async () => {
      findUser.mockResolvedValue({ id: 'creator-1', tags: [], isAdmin: false });
      await recallLakeMemoryForSession({
        userId: 'creator-1',
        query: 'q',
        dataLakeTags: ['datalake:p'],
        trustedLakesOnly: false,
        k: 5,
      });
      expect(recallLakeMemoryMock).not.toHaveBeenCalled();
    });
  });
});
