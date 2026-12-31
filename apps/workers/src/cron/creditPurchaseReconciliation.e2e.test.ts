import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { departedMemberSchedulesDb } from '@bike4mind/server-utils/organizations/departedMemberSchedulesDb';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import mongoose from 'mongoose';
import { CreditHolderType, CreditPurchaseStatus } from '@bike4mind/common';
import {
  CreditTransaction,
  Organization,
  User,
  creditTransactionRepository,
  friendshipRepository,
  userApiKeyRepository,
  userRepository,
} from '@bike4mind/database';
import { orgArtifactRoleRepository } from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { creditService, userService } from '@bike4mind/services';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';

const mockList = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/stripe/stripe', () => ({
  isStripeConfigured: () => true,
  stripe: { paymentIntents: { list: (...args: unknown[]) => mockList(...args) } },
}));
const mockPostMessageToSlack = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/slack/slack', () => ({
  postMessageToSlack: (...args: unknown[]) => mockPostMessageToSlack(...args),
}));
const mockEmitMetric = vi.fn();
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  emitMetric: (...args: unknown[]) => mockEmitMetric(...args),
}));

import { runCreditPurchaseReconciliation } from './creditPurchaseReconciliation';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let mongo: Awaited<ReturnType<typeof createMongoReplSet>>;
const adapters = { db: { creditTransactions: creditTransactionRepository }, creditHolderMethods: userRepository };

async function seedUser() {
  const user = await User.create({
    username: `reconcile-${new mongoose.Types.ObjectId()}`,
    name: 'Reconciliation fixture',
    currentCredits: 100,
  });
  return String(user._id);
}

const purchaseFields = (userId: string, paymentIntentId: string) => ({
  ownerId: userId,
  ownerType: CreditHolderType.User,
  amount: 1000,
  credits: 5000,
  status: CreditPurchaseStatus.Completed,
  stripePaymentIntentId: paymentIntentId,
});

const purchase = (userId: string, paymentIntentId: string) =>
  creditService.addCredits({ type: 'purchase', ...purchaseFields(userId, paymentIntentId) }, adapters);

const seedUncreditedPurchase = (userId: string, paymentIntentId: string) =>
  creditTransactionRepository.createTransaction('purchase', purchaseFields(userId, paymentIntentId));

function stripeReturns(userId: string, ...ids: string[]) {
  stripeReturnsForStage('test', userId, ...ids);
}

function stripeReturnsForStage(stage: string, userId: string, ...ids: string[]) {
  mockList.mockResolvedValue({
    data: ids.map(id => ({
      id,
      status: 'succeeded',
      amount: 1000,
      currency: 'usd',
      created: Math.floor(Date.now() / 1000),
      metadata: { environment: stage, credits: '5000', userId },
    })),
    has_more: false,
  });
}

beforeAll(async () => {
  mongo = await createMongoReplSet();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop({ doCleanup: false });
});

describe('credit purchase reconciliation against the real ledger', () => {
  it('flags a historical purchase recorded without a balance increment', async () => {
    const userId = await seedUser();
    await seedUncreditedPurchase(userId, 'pi_drifted');

    expect(await CreditTransaction.countDocuments({ stripePaymentIntentId: 'pi_drifted' })).toBe(1);
    expect((await User.findById(userId).lean())?.currentCredits).toBe(100);

    stripeReturns(userId, 'pi_drifted');
    const result = await runCreditPurchaseReconciliation();

    expect(result.ungranted).toEqual([
      expect.objectContaining({ paymentIntentId: 'pi_drifted', reason: 'balance_not_applied', userId }),
    ]);
    expect(mockPostMessageToSlack.mock.calls[0][0]).toContain('transaction recorded but balance never credited');
  });

  it('flags exactly one seeded ungranted purchase on the self-host call path', async () => {
    const userId = await seedUser();
    await seedUncreditedPurchase(userId, 'pi_selfhost_ungranted');
    await purchase(await seedUser(), 'pi_selfhost_granted');

    stripeReturnsForStage('selfhost', userId, 'pi_selfhost_ungranted', 'pi_selfhost_granted');
    const result = await runCreditPurchaseReconciliation(undefined, new Date(), {
      stage: 'selfhost',
      emitMetrics: false,
    });

    expect(result.checked).toBe(2);
    expect(result.ungranted).toEqual([
      expect.objectContaining({ paymentIntentId: 'pi_selfhost_ungranted', reason: 'balance_not_applied', userId }),
    ]);
    expect(mockEmitMetric).not.toHaveBeenCalled();
  });

  it('does not flag a purchase whose balance was credited', async () => {
    const userId = await seedUser();
    await purchase(userId, 'pi_applied');
    expect((await User.findById(userId).lean())?.currentCredits).toBe(5100);

    stripeReturns(userId, 'pi_applied');
    const result = await runCreditPurchaseReconciliation();

    expect(result).toMatchObject({ checked: 1, ungranted: [] });
    expect(mockPostMessageToSlack).not.toHaveBeenCalled();
  });

  it('stops flagging once an admin credit adjustment heals the balance', async () => {
    const userId = await seedUser();
    const admin = await User.create({
      username: `admin-${new mongoose.Types.ObjectId()}`,
      name: 'Admin fixture',
      isAdmin: true,
    });
    await seedUncreditedPurchase(userId, 'pi_healed');

    stripeReturns(userId, 'pi_healed');
    expect((await runCreditPurchaseReconciliation()).ungranted).toHaveLength(1);

    await userService.adminUpdateUser(
      String(admin._id),
      { id: userId, creditDelta: 5000, creditReason: 'repair failed purchase increment' },
      {
        db: {
          users: userRepository,
          organizations: Organization,
          friendship: friendshipRepository,
          orgArtifactRoles: orgArtifactRoleRepository,
          ...departedMemberSchedulesDb,
          dataLakes: dataLakeRepository,
          userApiKeys: userApiKeyRepository,
          creditTransactions: creditTransactionRepository,
        },
      }
    );
    expect((await User.findById(userId).lean())?.currentCredits).toBe(5100);

    const result = await runCreditPurchaseReconciliation();

    expect(result.ungranted).toEqual([]);
  });
});
