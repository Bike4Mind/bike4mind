import { describe, expect, it, vi } from 'vitest';
import {
  AdminUsersBulkExecuteRequestSchema,
  type AdminUsersBulkExecuteRequest,
  type AdminUsersBulkResult,
} from '../../app/utils/adminUsersBulk';
import { executeAdminUsersBulk, type ExecuteDeps } from './execute';
import { cohortHashOf, type BulkUser } from './resolve';

const ADMIN_ID = 'a'.repeat(24);
const BATCH_ID = 'batch-1';
const DETECTION_ID = 'd'.repeat(24);

const user: BulkUser = {
  id: 'b'.repeat(24),
  name: null,
  email: null,
  username: null,
  isAdmin: false,
  isBanned: false,
  isModerated: false,
  tags: [],
  currentCredits: 0,
  disputePending: false,
  moderationStatus: null,
};

const request: AdminUsersBulkExecuteRequest = {
  target: { kind: 'ids', userIds: [user.id] },
  action: { type: 'suspend' },
  reason: 'Confirmed abuse from the case brief',
  idempotencyKey: '00000000-0000-4000-8000-000000000001',
  expectedCount: 1,
  cohortHash: cohortHashOf([user]),
  detectionGrade: { items: [{ id: DETECTION_ID, expectedRevision: 2 }] },
};

const calls: string[] = [];

function dependencies(): ExecuteDeps {
  calls.length = 0;
  return {
    findUsersByIds: async () => [user],
    openFilterPages: vi.fn(),
    db: {
      findUser: vi.fn(async () => user),
      setFlag: vi.fn(async () => true),
      addTag: vi.fn(),
      removeTag: vi.fn(),
      revokeLiveApiKeys: vi.fn(async () => []),
      reactivateApiKeys: vi.fn(),
      adjustCredits: vi.fn(),
    },
    store: {
      claimDedup: vi.fn(async () => ({ claimed: true as const })),
      casUpdateDedup: vi.fn(async () => true),
      casDeleteDedup: vi.fn(),
      createOrUpdate: vi.fn(),
      findByKey: vi.fn(),
      readDedup: vi.fn(),
      deleteByKeyAndReturn: vi.fn(),
    },
    withTransaction: async callback => callback(),
    audit: vi.fn(async () => {
      calls.push('user committed');
    }),
    auditSummary: vi.fn(async () => undefined),
    blockEmailDomains: vi.fn(),
    endRealtimeConnections: vi.fn(),
    cancelSubscriptions: vi.fn(async () => ({ canceled: [], failed: [] })),
    gradeDetections: vi.fn(async () => {
      calls.push('graded');
      return { graded: 1, notGraded: 0 };
    }),
    logger: { error: vi.fn() },
    newBatchId: () => BATCH_ID,
  };
}

const actor = { id: ADMIN_ID, selfIds: [ADMIN_ID] };

describe('executeAdminUsersBulk detection grading', () => {
  it('grades the detections with the batch id once the users have committed', async () => {
    const deps = dependencies();

    const result = await executeAdminUsersBulk(request, actor, deps);

    expect(deps.gradeDetections).toHaveBeenCalledExactlyOnceWith({
      items: request.detectionGrade?.items,
      userIds: [user.id],
      reason: request.reason,
      reviewerId: ADMIN_ID,
      batchId: BATCH_ID,
    });
    expect(calls).toEqual(['user committed', 'graded']);
    expect(result).toMatchObject({ applied: 1, detectionGrade: { graded: 1, notGraded: 0 } });
  });

  it('returns the first result on a replay without grading again', async () => {
    const deps = dependencies();
    const first = { batchId: BATCH_ID, applied: 1 } as AdminUsersBulkResult;
    vi.mocked(deps.store.claimDedup).mockResolvedValue({
      claimed: false,
      existingData: { state: 'done', result: first },
    });

    expect(await executeAdminUsersBulk(request, actor, deps)).toBe(first);
    expect(deps.gradeDetections).not.toHaveBeenCalled();
  });

  it('keeps the committed users and reports the grade as failed when grading throws', async () => {
    const deps = dependencies();
    vi.mocked(deps.gradeDetections).mockRejectedValue(new Error('database unavailable'));

    const result = await executeAdminUsersBulk(request, actor, deps);

    expect(result).toMatchObject({ applied: 1, failed: [], detectionGrade: { graded: 0, notGraded: 1, failed: true } });
    expect(deps.logger?.error).toHaveBeenCalledWith(
      'Users bulk detection grading failed after the batch committed',
      expect.objectContaining({ batchId: BATCH_ID })
    );
  });

  it('grades nothing when every user failed', async () => {
    const deps = dependencies();
    vi.mocked(deps.db.findUser).mockResolvedValue(null);

    const result = await executeAdminUsersBulk(request, actor, deps);

    expect(result.failed).toHaveLength(1);
    expect(result.detectionGrade).toBeUndefined();
    expect(deps.gradeDetections).not.toHaveBeenCalled();
  });

  it('grades for users already suspended, whose accounts are in the requested state', async () => {
    const deps = dependencies();
    vi.mocked(deps.db.setFlag).mockResolvedValue(false);

    const result = await executeAdminUsersBulk(request, actor, deps);

    expect(result).toMatchObject({ applied: 0, skipped: 1, detectionGrade: { graded: 1 } });
  });

  it('reports the detections as not graded when the batch ran past its time budget', async () => {
    const deps = dependencies();
    let tick = 0;
    // Every read advances a minute, so the users finish but the grading step starts past the deadline.
    deps.now = () => new Date(Date.UTC(2026, 0, 1) + tick++ * 60_000);
    deps.budgetMs = 1;

    const result = await executeAdminUsersBulk(request, actor, deps);

    expect(result).toMatchObject({ applied: 1, remaining: 0, detectionGrade: { graded: 0, notGraded: 1 } });
    expect(deps.gradeDetections).not.toHaveBeenCalled();
  });

  it('refuses detectionGrade on an action that does not suspend', () => {
    const parsed = AdminUsersBulkExecuteRequestSchema.safeParse({ ...request, action: { type: 'restrict' } });

    expect(parsed.success).toBe(false);
    expect(AdminUsersBulkExecuteRequestSchema.safeParse({ ...request, action: { type: 'contain' } }).success).toBe(
      true
    );
  });
});
