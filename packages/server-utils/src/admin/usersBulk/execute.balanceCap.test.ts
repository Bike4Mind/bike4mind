import { describe, expect, it, vi } from 'vitest';
import { CreditBalanceCapExceededError, CreditHolderType, USER_CREDIT_BALANCE_CAP } from '@bike4mind/common';
import { executeAdminUsersBulk, type ApplyDeps } from './execute';
import { cohortHashOf, type BulkUser } from './resolve';

const user: BulkUser = {
  id: 'c'.repeat(24),
  name: null,
  email: 'capped@example.com',
  username: null,
  isAdmin: false,
  isBanned: false,
  isModerated: false,
  tags: [],
  currentCredits: 1_600_000,
  disputePending: false,
  moderationStatus: null,
};
const actorId = 'a'.repeat(24);
const action = { type: 'adjustCredits', mode: 'add', amount: 100_000 } as const;

function dependencies(): ApplyDeps {
  return {
    db: {
      findUser: vi.fn(async () => user),
      setFlag: vi.fn(),
      addTag: vi.fn(),
      removeTag: vi.fn(),
      revokeLiveApiKeys: vi.fn(),
      reactivateApiKeys: vi.fn(),
      adjustCredits: vi.fn(async () => {
        throw new CreditBalanceCapExceededError({
          ownerType: CreditHolderType.User,
          ownerId: user.id,
          balance: user.currentCredits,
          cap: USER_CREDIT_BALANCE_CAP,
          requestedCredits: action.amount,
        });
      }),
    },
    store: {
      claimDedup: vi.fn(async () => ({ claimed: true })),
      casUpdateDedup: vi.fn(async () => true),
      casDeleteDedup: vi.fn(),
      createOrUpdate: vi.fn(),
      findByKey: vi.fn(),
      readDedup: vi.fn(),
      deleteByKeyAndReturn: vi.fn(),
    },
    withTransaction: async callback => callback(),
    audit: vi.fn(),
    endRealtimeConnections: vi.fn(),
    cancelSubscriptions: vi.fn(),
  } as ApplyDeps;
}

describe('bulk credit adjustment past the balance cap', () => {
  it('fails that user with the room left and records the refusal as a denied credit action', async () => {
    const deps = dependencies();

    const result = await executeAdminUsersBulk(
      {
        target: { kind: 'ids', userIds: [user.id] },
        action,
        reason: 'Goodwill credits for the outage',
        idempotencyKey: 'balance-cap-test',
        expectedCount: 1,
        cohortHash: cohortHashOf([user]),
      },
      { id: actorId, selfIds: [actorId] },
      {
        ...deps,
        findUsersByIds: async () => [user],
        openFilterPages: vi.fn(),
        auditSummary: vi.fn(async () => undefined),
        blockEmailDomains: vi.fn(),
        gradeDetections: vi.fn(),
      }
    );

    expect(result.applied).toBe(0);
    expect(result.failed).toEqual([
      {
        userId: user.id,
        error: "This user's balance is 1,600,000. The maximum is 1,666,667, so you can grant up to 66,667.",
      },
    ]);
    expect(deps.audit).toHaveBeenCalledTimes(1);
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.credits.denied',
        user,
        details: expect.objectContaining({
          attemptedAction: 'user.bulk.credits_adjusted',
          batchId: expect.any(String),
          requestedCredits: 100_000,
          balance: 1_600_000,
          cap: USER_CREDIT_BALANCE_CAP,
        }),
      })
    );
  });
});
