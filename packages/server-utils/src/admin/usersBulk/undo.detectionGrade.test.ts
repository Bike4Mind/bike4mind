import { describe, expect, it, vi } from 'vitest';
import type { UndoRecord } from './ports';
import type { BulkUser } from './resolve';
import { undoAdminUsersBulk, type UndoDeps } from './undo';

const ADMIN_ID = 'a'.repeat(24);
const BATCH_ID = '00000000-0000-4000-8000-000000000002';

const user: BulkUser = {
  id: 'b'.repeat(24),
  name: null,
  email: null,
  username: null,
  isAdmin: false,
  isBanned: true,
  isModerated: false,
  tags: [],
  currentCredits: 0,
  disputePending: false,
  moderationStatus: null,
};

const record = (): UndoRecord => ({
  batchId: BATCH_ID,
  adminId: ADMIN_ID,
  action: 'suspend',
  undoExpiresAt: new Date(Date.now() + 30_000).toISOString(),
  users: [{ userId: user.id, banned: true }],
});

function dependencies(): UndoDeps {
  return {
    db: {
      findUser: vi.fn(async () => user),
      setFlag: vi.fn(async () => true),
      addTag: vi.fn(),
      removeTag: vi.fn(),
      revokeLiveApiKeys: vi.fn(),
      reactivateApiKeys: vi.fn(),
      adjustCredits: vi.fn(),
    },
    authorizeTarget: vi.fn(),
    store: {
      findByKey: vi.fn(async () => ({ result: record() }) as never),
      deleteByKeyAndReturn: vi.fn(async () => ({}) as never),
      createOrUpdate: vi.fn(),
      readDedup: vi.fn(async () => null),
      casDeleteDedup: vi.fn(),
    },
    withTransaction: async callback => callback(),
    audit: vi.fn(),
    unblockEmailDomains: vi.fn(),
    revertDetectionGrades: vi.fn(async () => 2),
    logger: { error: vi.fn() },
  };
}

describe('undoAdminUsersBulk detection grades', () => {
  it('reverts the batch detection grades once a user is restored', async () => {
    const deps = dependencies();

    const result = await undoAdminUsersBulk(BATCH_ID, ADMIN_ID, deps);

    expect(deps.revertDetectionGrades).toHaveBeenCalledExactlyOnceWith(BATCH_ID);
    expect(result).toMatchObject({ restored: 1, detectionGradesReverted: 2 });
  });

  it('still answers the undo when reverting the grades throws', async () => {
    const deps = dependencies();
    vi.mocked(deps.revertDetectionGrades).mockRejectedValue(new Error('database unavailable'));

    const result = await undoAdminUsersBulk(BATCH_ID, ADMIN_ID, deps);

    expect(result.restored).toBe(1);
    expect(result.detectionGradesReverted).toBeUndefined();
    expect(deps.logger?.error).toHaveBeenCalledWith(
      'Users bulk undo failed to revert detection grades',
      expect.objectContaining({ batchId: BATCH_ID })
    );
  });

  it('reverts the grades of a contain that only blocked domains, once they are released', async () => {
    const deps = dependencies();
    // Every account was already suspended, so the batch changed only the domain list.
    vi.mocked(deps.store.findByKey).mockResolvedValue({
      result: { ...record(), action: 'contain', users: [], blockedDomains: ['example.test'] },
    } as never);

    const result = await undoAdminUsersBulk(BATCH_ID, ADMIN_ID, deps);

    expect(result).toMatchObject({ restored: 0, unblockedDomains: ['example.test'], detectionGradesReverted: 2 });
    expect(deps.revertDetectionGrades).toHaveBeenCalledExactlyOnceWith(BATCH_ID);
  });

  it('leaves the grades when no user was restored', async () => {
    const deps = dependencies();
    vi.mocked(deps.db.findUser).mockResolvedValue(null);

    const result = await undoAdminUsersBulk(BATCH_ID, ADMIN_ID, deps);

    expect(result.restored).toBe(0);
    expect(deps.revertDetectionGrades).not.toHaveBeenCalled();
  });
});
