import { describe, expect, it, vi } from 'vitest';
import type { PublicLakeScope } from '@bike4mind/common';
import { ChatCompletionProcess } from './ChatCompletionProcess';

function makeService() {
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
  return { service, listLakeIdsForUser };
}

// Runs the real process() up to the line that copies the body's scope onto the turn; the stubbed
// context holds nothing else, so the turn stops on the next line and the throw is expected.
async function processWithBodyScope(service: ChatCompletionProcess, scope: PublicLakeScope | undefined) {
  const internals = service as unknown as {
    initializeProcessContext: () => Promise<unknown>;
    resolveThinkingVisibility: () => Promise<void>;
  };
  vi.spyOn(internals, 'initializeProcessContext').mockResolvedValue({ parsedBody: { publicLakeScope: scope } });
  vi.spyOn(internals, 'resolveThinkingVisibility').mockResolvedValue(undefined);
  await service
    .process({
      body: { publicLakeScope: scope },
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    } as unknown as Parameters<ChatCompletionProcess['process']>[0])
    .catch(() => undefined);
}

describe('ChatCompletionProcess.resolveFollowedLakeIds and the turn public lake scope', () => {
  it("returns no follow set for 'all', even with the flag on and follows present", async () => {
    const { service, listLakeIdsForUser } = makeService();
    await processWithBodyScope(service, 'all');
    await expect(service.resolveFollowedLakeIds()).resolves.toBeUndefined();
    expect(listLakeIdsForUser).not.toHaveBeenCalled();
  });

  it.each([['followed' as const], [undefined]])('returns the follow set for scope %s', async scope => {
    const { service, listLakeIdsForUser } = makeService();
    await processWithBodyScope(service, scope);
    await expect(service.resolveFollowedLakeIds()).resolves.toEqual(['lake-followed']);
    expect(listLakeIdsForUser).toHaveBeenCalledWith('user1');
  });
});
