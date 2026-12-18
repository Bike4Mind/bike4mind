import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { USER_CREDIT_BALANCE_CAP } from '@bike4mind/common';
import { cacheRepository, CreditTransaction, User, mongoose, withTransaction } from '@bike4mind/database';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../database/src/__test__/createMongoServer';
import { usersBulkDb, usersBulkExecuteDepsFor } from './adapters';
import { executeAdminUsersBulk } from './execute';
import { cohortHashOf } from './resolve';
import { undoAdminUsersBulk, type UndoDeps } from './undo';

// Credit-only operations must not invoke Stripe; keep external billing outside this integration test.
vi.mock('../../billing/cancelAccountSubscriptions', () => ({
  cancelAccountSubscriptions: vi.fn(() => {
    throw new Error('Unexpected subscription cancellation');
  }),
  subscriptionCancellationAudit: vi.fn(),
}));

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: Awaited<ReturnType<typeof createMongoReplSet>>;
const adminId = 'a'.repeat(24);

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await CreditTransaction.createIndexes();
});

afterEach(async () => {
  await User.deleteMany({});
  await CreditTransaction.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});

const undoDeps = (): UndoDeps => ({
  db: usersBulkDb,
  store: cacheRepository,
  withTransaction,
  authorizeTarget: () => {},
  audit: vi.fn(async () => null),
  unblockEmailDomains: vi.fn(async () => []),
  revertDetectionGrades: vi.fn(async () => 0),
});

describe('bulk deduction compensation with the balance cap', () => {
  it.each([
    { name: 'an existing paid balance above the cap', initial: USER_CREDIT_BALANCE_CAP + 100, purchased: 0 },
    { name: 'a purchase made after the deduction', initial: USER_CREDIT_BALANCE_CAP - 100, purchased: 1_000 },
  ])('restores $name when undo returns deducted credits', async ({ initial, purchased }) => {
    const user = await User.create({
      name: 'Bulk undo recipient',
      username: 'bulk-undo',
      password: null,
      hasUsablePassword: false,
      currentCredits: initial,
    });
    const target = await usersBulkDb.findUser(user.id);
    if (!target) throw new Error('Seeded user missing');
    const executed = await executeAdminUsersBulk(
      {
        target: { kind: 'ids', userIds: [user.id] },
        action: { type: 'adjustCredits', mode: 'subtract', amount: 50 },
        reason: 'Correct an accidental adjustment',
        idempotencyKey: crypto.randomUUID(),
        expectedCount: 1,
        cohortHash: cohortHashOf([target]),
      },
      { id: adminId, selfIds: [adminId] },
      usersBulkExecuteDepsFor(
        vi.fn(async () => null),
        'Test deduction'
      )
    );
    expect(executed.applied).toBe(1);
    expect((await User.findById(user.id).lean())?.currentCredits).toBe(initial - 50);
    if (purchased > 0) await User.updateOne({ _id: user.id }, { $inc: { currentCredits: purchased } });

    const outcomes = await Promise.allSettled([
      undoAdminUsersBulk(executed.batchId, adminId, undoDeps()),
      undoAdminUsersBulk(executed.batchId, adminId, undoDeps()),
    ]);
    const successful = outcomes.filter(outcome => outcome.status === 'fulfilled');
    expect(successful).toHaveLength(1);
    expect(successful[0]?.value).toMatchObject({ restored: 1, failed: [] });
    expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
    await expect(undoAdminUsersBulk(executed.batchId, adminId, undoDeps())).rejects.toThrow('can no longer be undone');
    expect((await User.findById(user.id).lean())?.currentCredits).toBe(initial + purchased);
    expect(await CreditTransaction.countDocuments({ ownerId: user.id, type: 'generic_add' })).toBe(1);
  });

  it('still refuses an ordinary admin grant above the cap', async () => {
    const user = await User.create({
      name: 'Capped recipient',
      username: 'bulk-capped',
      password: null,
      hasUsablePassword: false,
      currentCredits: USER_CREDIT_BALANCE_CAP + 100,
    });
    await expect(
      withTransaction(() =>
        usersBulkDb.adjustCredits({
          userId: user.id,
          delta: 50,
          purpose: 'adjustment',
          actorId: adminId,
          previousBalance: USER_CREDIT_BALANCE_CAP + 100,
          note: 'Ordinary grant',
          batchId: crypto.randomUUID(),
        })
      )
    ).rejects.toThrow('maximum');
    expect((await User.findById(user.id).lean())?.currentCredits).toBe(USER_CREDIT_BALANCE_CAP + 100);
    expect(await CreditTransaction.countDocuments({ ownerId: user.id })).toBe(0);
  });
});
