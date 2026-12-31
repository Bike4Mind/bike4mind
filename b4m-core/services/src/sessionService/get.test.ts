import { describe, expect, it, vi } from 'vitest';
import { spaceReachOf, type ISessionRepository, type IUserRepository } from '@bike4mind/common';
import { getSession } from './get';

const SESSION_ID = '507f1f77bcf86cd799439011';

const adapters = (user: object | null) => {
  const findAccessibleById = vi.fn().mockResolvedValue({ id: SESSION_ID });
  return {
    findAccessibleById,
    db: {
      sessions: { shareable: { findAccessibleById } } as unknown as ISessionRepository,
      users: { findById: vi.fn().mockResolvedValue(user) } as unknown as IUserRepository,
    },
  };
};

describe('getSession', () => {
  it('carries the caller Space reach onto the user it re-fetches', async () => {
    const { db, findAccessibleById } = adapters({ id: 'u1', groups: [] });
    const spaceReach = { spaceIds: ['s1'], organizationIds: [] };
    await getSession('u1', { id: SESSION_ID }, { db }, { spaceReach });
    expect(spaceReachOf(findAccessibleById.mock.calls[0][0])).toEqual(spaceReach);
  });

  it('reads without Space reach when none is passed', async () => {
    const { db, findAccessibleById } = adapters({ id: 'u1', groups: [] });
    await getSession('u1', { id: SESSION_ID }, { db });
    expect(spaceReachOf(findAccessibleById.mock.calls[0][0])).toBeUndefined();
  });

  it('404s an unknown user', async () => {
    await expect(getSession('u1', { id: SESSION_ID }, { db: adapters(null).db })).rejects.toThrow('User not found');
  });
});
