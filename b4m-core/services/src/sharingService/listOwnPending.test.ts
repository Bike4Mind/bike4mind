import { describe, it, expect, beforeEach, vi, Mock } from 'vitest';
import { listOwnPendingInvites } from './listOwnPending';

describe('sharingService - listOwnPendingInvites', () => {
  const user = { id: 'user-1', email: 'u1@example.com' } as any;

  let db: { invites: { findAllByPendingUserIdOrEmail: Mock; countPendingByUserId: Mock } };

  beforeEach(() => {
    vi.clearAllMocks();
    db = { invites: { findAllByPendingUserIdOrEmail: vi.fn(), countPendingByUserId: vi.fn() } };
  });

  it('returns the page of data plus the total count', async () => {
    db.invites.countPendingByUserId.mockResolvedValue(3);
    db.invites.findAllByPendingUserIdOrEmail.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);

    const result = await listOwnPendingInvites(user, { limit: 2, page: 1 }, { db } as any);

    expect(result.total).toBe(3);
    expect(result.data).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(db.invites.countPendingByUserId).toHaveBeenCalledWith('user-1');
    expect(db.invites.findAllByPendingUserIdOrEmail).toHaveBeenCalledExactlyOnceWith('user-1', { limit: 2, page: 1 });
  });

  it('returns empty data/zero total when the user has no pending invites', async () => {
    db.invites.countPendingByUserId.mockResolvedValue(0);
    db.invites.findAllByPendingUserIdOrEmail.mockResolvedValue([]);
    const result = await listOwnPendingInvites(user, { limit: 20, page: 1 }, { db } as any);
    expect(result).toEqual({ data: [], total: 0 });
  });
});
