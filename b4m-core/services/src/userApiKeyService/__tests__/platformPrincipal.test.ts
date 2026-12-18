import { describe, expect, it, vi } from 'vitest';
import {
  ApiKeyScope,
  ForbiddenError,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  type IUserApiKeyRepository,
} from '@bike4mind/common';
import { createUserApiKey } from '../create';

describe('createUserApiKey - platform lakes system user', () => {
  it('refuses to mint a key for the principal, and writes nothing', async () => {
    const repo = { create: vi.fn(), createIfUnderCap: vi.fn(), countActiveByUserId: vi.fn() };
    await expect(
      createUserApiKey(
        PLATFORM_LAKES_SYSTEM_USER_ID,
        { name: 'k', scopes: [ApiKeyScope.OVERWATCH_INGEST_WRITE], productId: 'p', productName: 'P' },
        {
          trust: { status: 'trusted' },
          db: { userApiKeys: repo as unknown as IUserApiKeyRepository, agents: { findById: vi.fn() } },
          systemUserId: PLATFORM_LAKES_SYSTEM_USER_ID,
        }
      )
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.createIfUnderCap).not.toHaveBeenCalled();
  });
});
