import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';

const h = vi.hoisted(() => ({ findById: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  User: {},
  mongoose: {},
  userRepository: { findById: h.findById },
}));
vi.mock('@server/users/accountDeletion', () => ({ findOwnedOrganizations: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataSubject/subjectErasurePlan', () => ({ SubjectErasurePlan: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataSubject/accountSubject', () => ({ resolveAccountDataSubject: vi.fn() }));
vi.mock('@bike4mind/server-utils/dataSubject/subjectMatcher', () => ({ assertEveryModelClassified: vi.fn() }));

import { findErasureTarget } from './adminErasure';

const actor = { isAdmin: true } as Parameters<typeof findErasureTarget>[0];

describe('findErasureTarget', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses the platform lakes system user before the preview or the erasure can run', async () => {
    h.findById.mockResolvedValue({ id: PLATFORM_LAKES_SYSTEM_USER_ID, isSystem: true });
    await expect(findErasureTarget(actor, PLATFORM_LAKES_SYSTEM_USER_ID)).rejects.toMatchObject({ statusCode: 403 });
  });
});
