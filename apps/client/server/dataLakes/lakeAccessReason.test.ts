import { describe, it, expect } from 'vitest';
import { labelLakeAccessReasons, lakeAccessReason, type LakeAccessReasonCaller } from './lakeAccessReason';

const caller = (over: Partial<LakeAccessReasonCaller> = {}): LakeAccessReasonCaller => ({
  organizationIds: [],
  userTags: [],
  entitlementKeys: [],
  grantedLakeIds: [],
  orgGrantedLakes: {},
  followedLakeIds: new Set(),
  ...over,
});
const row = (over: Record<string, unknown> = {}) => ({ id: 'lake-1', isOwn: false, canManage: false, ...over });

describe('lakeAccessReason precedence', () => {
  const everything = caller({
    organizationIds: ['org-1'],
    userTags: ['Beta'],
    grantedLakeIds: ['lake-1'],
    followedLakeIds: new Set(['lake-1']),
  });
  const allArms = { organizationId: 'org-1', requiredUserTag: 'beta' };

  it.each([
    ['owner', row({ ...allArms, isOwn: true, canManage: true })],
    ['manager', row({ ...allArms, canManage: true })],
    ['organization', row(allArms)],
    ['shared', row({ requiredUserTag: 'beta' })],
  ])('%s wins over every lower arm', (reason, r) => {
    expect(lakeAccessReason(r, everything)).toBe(reason);
  });

  it('tag wins over followed, by tag or entitlement', () => {
    const followed = new Set(['lake-1']);
    expect(
      lakeAccessReason(row({ requiredUserTag: 'BETA' }), caller({ userTags: ['beta'], followedLakeIds: followed }))
    ).toBe('tag');
    expect(
      lakeAccessReason(
        row({ requiredEntitlement: 'x:y' }),
        caller({ entitlementKeys: [' X:Y '], followedLakeIds: followed })
      )
    ).toBe('tag');
  });

  it('followed beats public, and public is the fallback', () => {
    expect(lakeAccessReason(row(), caller({ followedLakeIds: new Set(['lake-1']) }))).toBe('followed');
    expect(lakeAccessReason(row(), caller())).toBe('public');
  });

  it('an org-principal grant reads as shared', () => {
    expect(lakeAccessReason(row(), caller({ orgGrantedLakes: { 'org-9': ['lake-1'] } }))).toBe('shared');
  });
});

describe('labelLakeAccessReasons', () => {
  const rows = [
    row({ id: 'a', isPublic: true }),
    row({ id: 'b', isPublic: true }),
    row({ id: 'c', isOwn: true, isPublic: true }),
    row({ id: 'd' }),
  ];
  const c = caller({ followedLakeIds: new Set(['b']) });

  it('keeps every row when the filter is off', () => {
    expect(labelLakeAccessReasons(rows, c, false).map(r => r.accessReason)).toEqual([
      'public',
      'followed',
      'owner',
      'public',
    ]);
  });

  it('drops unfollowed public lakes only, keeping followed, own and registry rows', () => {
    expect(labelLakeAccessReasons(rows, c, true).map(r => r.id)).toEqual(['b', 'c', 'd']);
  });

  it('adds sharedViaSpace only to a shared lake the caller reaches through a Space', () => {
    const space = { id: 'sp1', name: 'Research' };
    const labeled = labelLakeAccessReasons(
      [row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c', isOwn: true })],
      caller({ grantedLakeIds: ['a', 'b', 'c'], spaceSharedLakes: { a: space, c: space } }),
      false
    );
    expect(labeled.find(r => r.id === 'a')).toMatchObject({ accessReason: 'shared', sharedViaSpace: space });
    expect(labeled.find(r => r.id === 'b')).not.toHaveProperty('sharedViaSpace');
    expect(labeled.find(r => r.id === 'c')).toMatchObject({ accessReason: 'owner' });
    expect(labeled.find(r => r.id === 'c')).not.toHaveProperty('sharedViaSpace');
  });
});
