import { describe, it, expect, vi } from 'vitest';
import {
  DATA_LAKES,
  lakeAccessReason,
  type AccessContext,
  type IDataLakeDocument,
  type LakeAccessReasonCaller,
} from '@bike4mind/common';
import { describeLakeForViewer, loadLakeViewer } from './describeLakeForViewer';
import { listAllDataLakes, listDataLakes } from './listDataLakes';
import type { LakeGrant } from './manageRule';

const ctx = (overrides: Partial<AccessContext> = {}): AccessContext => ({
  userId: 'alice',
  isAdmin: false,
  userTags: [],
  organizationIds: [],
  ...overrides,
});

const lake = (overrides: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
  ({
    id: 'lake1',
    name: 'Lake',
    slug: 'lake',
    fileTagPrefix: 'lk:',
    datalakeTag: 'datalake:lake',
    createdByUserId: 'alice',
    status: 'active',
    ...overrides,
  }) as IDataLakeDocument;

const caller = (followed: string[] = []): LakeAccessReasonCaller => ({
  organizationIds: [],
  userTags: [],
  entitlementKeys: [],
  grantedLakeIds: [],
  orgGrantedLakes: {},
  followedLakeIds: new Set(followed),
});

const repos = (lakes: IDataLakeDocument[], grants: Array<LakeGrant & { dataLakeId: string }>, pending = {}) => ({
  dataLakes: {
    findAccessible: vi.fn().mockResolvedValue(lakes),
    find: vi.fn().mockResolvedValue(lakes),
    findIdsCreatedBy: vi.fn().mockResolvedValue([]),
  },
  dataLakeAccessGrants: {
    listActiveByLakes: vi.fn().mockResolvedValue(grants),
    listByPrincipal: vi.fn().mockResolvedValue([]),
  },
  dataLakeProposals: { countPendingByLakes: vi.fn().mockResolvedValue(pending) },
});

const curatorGrant = { dataLakeId: 'lake1', principalType: 'user', principalId: 'cara', role: 'curator' } as const;

describe('describeLakeForViewer', () => {
  it('gives the owner every manage flag, the pending count and the owner reason', () => {
    expect(describeLakeForViewer(lake(), ctx(), [], { pendingProposalCount: 3, reasonCaller: caller() })).toEqual({
      canManage: true,
      canManageSettings: true,
      canRebuild: true,
      isOwn: true,
      pendingProposalCount: 3,
      accessReason: 'owner',
    });
  });

  it('treats a curator grant as manager, not owner', () => {
    const viewer = describeLakeForViewer(lake(), ctx({ userId: 'cara' }), [curatorGrant], {
      reasonCaller: caller(),
    });
    expect(viewer).toMatchObject({ canManage: true, isOwn: false, accessReason: 'manager' });
  });

  it('drops the pending count for a reader, and labels a public lake followed or public', () => {
    const reader = ctx({ userId: 'rob' });
    const followed = describeLakeForViewer(lake({ isPublic: true }), reader, [], {
      pendingProposalCount: 4,
      reasonCaller: caller(['lake1']),
      followedLakeIds: new Set(['lake1']),
    });
    expect(followed).toEqual({
      canManage: false,
      canManageSettings: false,
      canRebuild: false,
      isOwn: false,
      accessReason: 'followed',
      isFollowed: true,
    });
    expect('pendingProposalCount' in followed).toBe(false);

    const notFollowed = describeLakeForViewer(lake({ isPublic: true }), reader, [], {
      reasonCaller: caller(),
      followedLakeIds: new Set(),
    });
    expect(notFollowed).toMatchObject({ accessReason: 'public', isFollowed: false });
  });

  it('gives a platform admin manage rights and no access reason', () => {
    const viewer = describeLakeForViewer(lake(), ctx({ userId: 'root', isAdmin: true }), [], {
      reasonCaller: caller(),
    });
    expect(viewer).toMatchObject({ canManage: true, isOwn: false });
    expect('accessReason' in viewer).toBe(false);
  });

  it('keeps a built-in lake unmanageable, with settings and rebuild for an admin only', () => {
    const builtIn = { id: DATA_LAKES[0].id, createdByUserId: '' };
    expect(describeLakeForViewer(builtIn, ctx({ isAdmin: true }), [])).toEqual({
      canManage: false,
      canManageSettings: true,
      canRebuild: true,
      isOwn: false,
    });
    expect(describeLakeForViewer(builtIn, ctx(), [])).toEqual({
      canManage: false,
      canManageSettings: false,
      canRebuild: false,
      isOwn: false,
    });
  });
});

describe('describeLakeForViewer agrees with the list rows', () => {
  const pick = (row: object | undefined) => {
    const r = row as Record<string, unknown>;
    return {
      canManage: r.canManage,
      canManageSettings: r.canManageSettings,
      canRebuild: r.canRebuild,
      isOwn: r.isOwn,
      pendingProposalCount: r.pendingProposalCount,
    };
  };
  const viewerFlags = (v: ReturnType<typeof describeLakeForViewer>) => ({
    canManage: v.canManage,
    canManageSettings: v.canManageSettings,
    canRebuild: v.canRebuild,
    isOwn: v.isOwn,
    pendingProposalCount: v.pendingProposalCount,
  });

  it.each([
    ['owner', ctx(), [] as Array<LakeGrant & { dataLakeId: string }>],
    ['curator via grant', ctx({ userId: 'cara' }), [curatorGrant]],
    ['reader of a public lake', ctx({ userId: 'rob' }), []],
  ])('for the %s', async (_label, who, grants) => {
    const l = lake({ isPublic: true });
    const rows = await listDataLakes(who, { db: repos([l], grants, { lake1: 2 }) });
    const row = rows.find(r => r.id === 'lake1');
    const viewer = describeLakeForViewer(l, who, grants, { pendingProposalCount: 2, reasonCaller: caller() });
    expect(viewerFlags(viewer)).toEqual(pick(row));
    if (row) expect(viewer.accessReason).toBe(lakeAccessReason(row, caller()));
  });

  it('for a platform admin', async () => {
    const admin = ctx({ userId: 'root', isAdmin: true });
    const rows = await listAllDataLakes(admin, { db: repos([lake()], [], { lake1: 2 }) });
    expect(viewerFlags(describeLakeForViewer(lake(), admin, [], { pendingProposalCount: 2 }))).toEqual(
      pick(rows.find(r => r.id === 'lake1'))
    );
    const builtIn = DATA_LAKES[0];
    expect(viewerFlags(describeLakeForViewer({ id: builtIn.id, createdByUserId: '' }, admin, []))).toEqual(
      pick(rows.find(r => r.id === builtIn.id))
    );
  });
});

describe('loadLakeViewer', () => {
  it('never reads the proposal count for a reader', async () => {
    const proposals = { countPendingByLakes: vi.fn().mockResolvedValue({ lake1: 5 }) };
    const viewer = await loadLakeViewer(lake(), ctx({ userId: 'rob' }), [], { proposals });
    expect(proposals.countPendingByLakes).not.toHaveBeenCalled();
    expect('pendingProposalCount' in viewer).toBe(false);
  });

  it('reads the count for a manager and leaves it out when the read fails', async () => {
    const proposals = { countPendingByLakes: vi.fn().mockResolvedValue({ lake1: 5 }) };
    expect((await loadLakeViewer(lake(), ctx(), [], { proposals })).pendingProposalCount).toBe(5);

    proposals.countPendingByLakes.mockRejectedValue(new Error('down'));
    const viewer = await loadLakeViewer(lake(), ctx(), [], { proposals });
    expect(viewer.canManage).toBe(true);
    expect('pendingProposalCount' in viewer).toBe(false);
  });
});
