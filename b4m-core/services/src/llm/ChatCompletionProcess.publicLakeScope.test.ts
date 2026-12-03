import { describe, expect, it, vi } from 'vitest';
import type { PublicLakeScope } from '@bike4mind/common';
import { ChatCompletionProcess } from './ChatCompletionProcess';

function makeService(scope: PublicLakeScope | undefined) {
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const listLakeIdsForUser = vi.fn().mockResolvedValue(['lake-followed']);
  // The options are a wide host-wiring bag; the follow set reads only the db adapters and the user.
  const service = new ChatCompletionProcess({
    logger,
    wsHttpsUrl: '',
    user: { id: 'user1' },
    db: {
      adminSettings: { getSettingsValue: vi.fn().mockResolvedValue(true) },
      lakeFollows: { listLakeIdsForUser },
    },
  } as unknown as ConstructorParameters<typeof ChatCompletionProcess>[0]);
  (service as unknown as { turnPublicLakeScope: PublicLakeScope | undefined }).turnPublicLakeScope = scope;
  return { service, listLakeIdsForUser };
}

describe('ChatCompletionProcess.resolveFollowedLakeIds and the turn public lake scope', () => {
  it("returns no follow set for 'all', even with the flag on and follows present", async () => {
    const { service, listLakeIdsForUser } = makeService('all');
    await expect(service.resolveFollowedLakeIds()).resolves.toBeUndefined();
    expect(listLakeIdsForUser).not.toHaveBeenCalled();
  });

  it.each([['followed' as const], [undefined]])('returns the follow set for scope %s', async scope => {
    const { service, listLakeIdsForUser } = makeService(scope);
    await expect(service.resolveFollowedLakeIds()).resolves.toEqual(['lake-followed']);
    expect(listLakeIdsForUser).toHaveBeenCalledWith('user1');
  });
});
