import { describe, it, expect, vi } from 'vitest';
import { spaceIdsForTurn } from './spaceIdsForTurn';

describe('spaceIdsForTurn', () => {
  const membership = () => ({ liveSpaceIdsForUser: vi.fn(async (userId: string) => [`space-of-${userId}`]) });

  it('reads Space ids once per turn', async () => {
    const spaces = membership();
    const scope = {};
    expect(await spaceIdsForTurn(scope, 'u1', spaces)).toEqual(['space-of-u1']);
    expect(await spaceIdsForTurn(scope, 'u1', spaces)).toEqual(['space-of-u1']);
    expect(spaces.liveSpaceIdsForUser).toHaveBeenCalledTimes(1);
  });

  it('does not share an entry between turns or users', async () => {
    const spaces = membership();
    const scope = {};
    await spaceIdsForTurn({}, 'u1', spaces);
    await spaceIdsForTurn(scope, 'u1', spaces);
    expect(await spaceIdsForTurn(scope, 'u2', spaces)).toEqual(['space-of-u2']);
    expect(spaces.liveSpaceIdsForUser).toHaveBeenCalledTimes(3);
  });

  it('re-reads after a failed read instead of caching the failure', async () => {
    const spaces = {
      liveSpaceIdsForUser: vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(['s1']),
    };
    const scope = {};
    await expect(spaceIdsForTurn(scope, 'u1', spaces)).rejects.toThrow('db down');
    expect(await spaceIdsForTurn(scope, 'u1', spaces)).toEqual(['s1']);
  });
});
