import { PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { lakeMemoryOwnerId } from './lakeMemoryOwnerId';

describe('lakeMemoryOwnerId', () => {
  it('is the creator for a person-owned lake', () => {
    expect(lakeMemoryOwnerId({ createdByUserId: 'u1', ownerKind: undefined })).toBe('u1');
  });

  it('is the platform principal for a platform lake, never the creator', () => {
    expect(lakeMemoryOwnerId({ createdByUserId: 'u1', ownerKind: 'platform' })).toBe(PLATFORM_LAKES_SYSTEM_USER_ID);
  });
});
