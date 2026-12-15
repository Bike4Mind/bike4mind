import { describe, it, expect } from 'vitest';
import { PLATFORM_LAKES_SYSTEM_USER_ID, type AccessContext, type IDataLakeDocument } from '@bike4mind/common';
import { classifyLakeAccess } from './classifyLakeAccess';
import type { LakeGrant } from './manageRule';

type LakeShape = Pick<
  IDataLakeDocument,
  | 'createdByUserId'
  | 'ownerKind'
  | 'releasedAt'
  | 'organizationId'
  | 'requiredUserTag'
  | 'requiredEntitlement'
  | 'isPublic'
>;

const platformLake = (over: Partial<LakeShape> = {}): LakeShape => ({
  createdByUserId: 'creator',
  ownerKind: 'platform',
  releasedAt: undefined,
  organizationId: undefined,
  requiredUserTag: 'clinician',
  requiredEntitlement: undefined,
  isPublic: false,
  ...over,
});

const ctx = (over: Partial<AccessContext> = {}): AccessContext => ({
  userId: 'reader',
  isAdmin: false,
  userTags: ['clinician'],
  organizationIds: [],
  ...over,
});

const principalOwner: LakeGrant = { principalType: 'user', principalId: PLATFORM_LAKES_SYSTEM_USER_ID, role: 'owner' };

describe('classifyLakeAccess - platform lake Private vs Released', () => {
  it('denies a tag holder while unreleased', () => {
    expect(classifyLakeAccess(platformLake(), ctx())).toEqual({ allowed: false, arm: 'platform-private' });
  });

  it('denies an entitlement holder while unreleased', () => {
    const lake = platformLake({ requiredUserTag: undefined, requiredEntitlement: 'optihashi:pro' });
    expect(classifyLakeAccess(lake, ctx({ userTags: [], entitlementKeys: ['optihashi:pro'] }))).toEqual({
      allowed: false,
      arm: 'platform-private',
    });
  });

  it('denies a gate holder even when isPublic is set', () => {
    expect(classifyLakeAccess(platformLake({ isPublic: true }), ctx())).toEqual({
      allowed: false,
      arm: 'platform-private',
    });
  });

  it('allows the platform admin while unreleased', () => {
    expect(classifyLakeAccess(platformLake(), ctx({ isAdmin: true }))).toEqual({ allowed: true, arm: 'owner-admin' });
  });

  it('allows the principal through its owner grant while unreleased', () => {
    expect(
      classifyLakeAccess(platformLake(), ctx({ userId: PLATFORM_LAKES_SYSTEM_USER_ID }), [principalOwner])
    ).toEqual({
      allowed: true,
      arm: 'owner-admin',
    });
  });

  it('does not let the creator through on provenance alone', () => {
    expect(classifyLakeAccess(platformLake(), ctx({ userId: 'creator' }))).toEqual({
      allowed: false,
      arm: 'platform-private',
    });
  });

  it('allows a gate holder once released', () => {
    expect(classifyLakeAccess(platformLake({ releasedAt: new Date('2026-01-01') }), ctx())).toEqual({
      allowed: true,
      arm: 'requirement',
    });
  });

  it('still denies a non-holder once released', () => {
    expect(classifyLakeAccess(platformLake({ releasedAt: new Date('2026-01-01') }), ctx({ userTags: [] }))).toEqual({
      allowed: false,
      arm: 'requirement',
    });
  });

  it('leaves a lake with no ownerKind on the legacy arms', () => {
    expect(classifyLakeAccess(platformLake({ ownerKind: undefined }), ctx())).toEqual({
      allowed: true,
      arm: 'requirement',
    });
  });
});
