import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  CreditBalanceCapExceededError,
  CreditHolderType,
  CreditPurchaseStatus,
  type ICreditHolderMethods,
  USER_CREDIT_BALANCE_CAP,
} from '@bike4mind/common';
import {
  Agent,
  CreditLot,
  CreditTransaction,
  Organization,
  User,
  agentRepository,
  creditLotRepository,
  creditTransactionRepository,
  organizationRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { creditService } from '@bike4mind/services';
import { grantCreditPurchase } from './grantCreditPurchase';
import { deleteAgent } from '../agents/deleteAgent';
import { transferCreditsToAgent } from '../agents/transferCreditsToAgent';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await CreditTransaction.createIndexes();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([
    Agent.deleteMany({}, { hardDelete: true }),
    CreditLot.deleteMany({}),
    CreditTransaction.deleteMany({}),
    Organization.deleteMany({}),
    User.deleteMany({}),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

const transactionId = 'credit-grant:test';
const startingCredits = 100;
const grantCredits = 50;

const seedUser = () =>
  User.create({
    name: 'Test recipient',
    username: 'test-recipient',
    password: null,
    hasUsablePassword: false,
    currentCredits: startingCredits,
  });

const userBalance = async (id: string) => (await User.findById(id).lean())?.currentCredits;

const holderCases = [
  {
    ownerType: CreditHolderType.User,
    creditHolderMethods: userRepository,
    seed: async () => (await seedUser()).id,
    balanceOf: userBalance,
  },
  {
    ownerType: CreditHolderType.Organization,
    creditHolderMethods: organizationRepository,
    seed: async () =>
      (
        await Organization.create({
          name: 'Test organization',
          userId: (await seedUser()).id,
          currentCredits: startingCredits,
        })
      ).id,
    balanceOf: async (id: string) => (await Organization.findById(id).lean())?.currentCredits,
  },
  {
    ownerType: CreditHolderType.Agent,
    creditHolderMethods: agentRepository,
    seed: async () =>
      (
        await Agent.create({
          name: 'Test agent',
          description: 'Credit grant recipient',
          userId: (await seedUser()).id,
          currentCredits: startingCredits,
        })
      ).id,
    balanceOf: async (id: string) => (await Agent.findById(id).lean())?.currentCredits,
  },
] satisfies Array<{
  ownerType: CreditHolderType;
  creditHolderMethods: ICreditHolderMethods;
  seed(): Promise<string>;
  balanceOf(id: string): Promise<number | undefined>;
}>;

const grantFor = (ownerId: string, ownerType = CreditHolderType.User) =>
  ({
    type: 'generic_add',
    ownerId,
    ownerType,
    credits: grantCredits,
    description: 'Test credit grant',
    transactionId,
  }) as const;

const adaptersFor = (creditHolderMethods: ICreditHolderMethods = userRepository) => ({
  db: { creditTransactions: creditTransactionRepository },
  creditHolderMethods,
  balanceCap: 'exempt' as const,
});

const ledgerRows = () => CreditTransaction.countDocuments({ transactionId });

describe('addCredits on a real replica set', () => {
  it.each(holderCases)(
    'rolls back a failed $ownerType balance write and applies the retry only once',
    async ({ ownerType, creditHolderMethods, seed, balanceOf }) => {
      const ownerId = await seed();
      const grant = grantFor(ownerId, ownerType);
      const adapters = adaptersFor(creditHolderMethods);
      vi.spyOn(adapters.creditHolderMethods, 'incrementCredits').mockRejectedValueOnce(
        new Error('balance write failed')
      );

      await expect(creditService.addCredits(grant, adapters)).rejects.toThrow('balance write failed');
      expect(await ledgerRows()).toBe(0);
      expect(await balanceOf(ownerId)).toBe(startingCredits);

      await expect(creditService.addCredits(grant, adapters)).resolves.toMatchObject({
        currentCredits: startingCredits + grantCredits,
      });
      await expect(creditService.addCreditsWithLedgerRow(grant, adapters)).resolves.toMatchObject({
        creditHolder: { currentCredits: startingCredits + grantCredits },
        creditTransactionId: undefined,
      });
      expect(await ledgerRows()).toBe(1);
      expect(await balanceOf(ownerId)).toBe(startingCredits + grantCredits);
    }
  );

  it('uses the caller transaction to credit a newly created holder and handle a replay', async () => {
    const transaction = vi.spyOn(mongoose.connection, 'transaction');
    const ownerId = await withTransaction(async () => {
      const user = await seedUser();
      const grant = grantFor(user.id);

      await creditService.addCredits(grant, adaptersFor());
      await expect(creditService.addCreditsWithLedgerRow(grant, adaptersFor())).resolves.toMatchObject({
        creditHolder: { currentCredits: startingCredits + grantCredits },
        creditTransactionId: undefined,
      });

      return user.id;
    });

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(await ledgerRows()).toBe(1);
    expect(await userBalance(ownerId)).toBe(startingCredits + grantCredits);
  });

  it('rolls back both grant writes when the caller transaction fails later', async () => {
    const user = await seedUser();

    await expect(
      withTransaction(async () => {
        await creditService.addCredits(grantFor(user.id), adaptersFor());
        expect(await ledgerRows()).toBe(1);
        expect(await userBalance(user.id)).toBe(startingCredits + grantCredits);
        throw new Error('caller failed');
      })
    ).rejects.toThrow('caller failed');

    expect(await ledgerRows()).toBe(0);
    expect(await userBalance(user.id)).toBe(startingCredits);
  });

  it('rolls back when the caller catches the balance write failure inside its transaction', async () => {
    const user = await seedUser();
    const failure = new Error('balance write failed');
    vi.spyOn(userRepository, 'incrementCredits').mockRejectedValueOnce(failure);

    await expect(
      withTransaction(async () => {
        await expect(creditService.addCredits(grantFor(user.id), adaptersFor())).rejects.toBe(failure);
      })
    ).rejects.toBe(failure);

    expect(await ledgerRows()).toBe(0);
    expect(await userBalance(user.id)).toBe(startingCredits);
  });

  it('gives concurrent copies of the same grant one ledger row and one balance increment', async () => {
    const user = await seedUser();
    const grant = grantFor(user.id);
    const adapters = adaptersFor();

    const results = await Promise.all([
      creditService.addCreditsWithLedgerRow(grant, adapters),
      creditService.addCreditsWithLedgerRow(grant, adapters),
    ]);

    expect(results.filter(result => result.creditTransactionId)).toHaveLength(1);
    expect(await ledgerRows()).toBe(1);
    expect(await userBalance(user.id)).toBe(startingCredits + grantCredits);
  });

  it('keeps the committed ledger and balance when the optional lot write fails', async () => {
    const user = await seedUser();
    let stateAtLotWrite: { rows: number; balance: number | undefined } | undefined;
    const lotWrite = vi.spyOn(creditLotRepository, 'create').mockImplementationOnce(async () => {
      stateAtLotWrite = { rows: await ledgerRows(), balance: await userBalance(user.id) };
      throw new Error('lot write failed');
    });

    await withTransaction(() =>
      creditService.addCredits(grantFor(user.id), {
        ...adaptersFor(),
        db: { creditTransactions: creditTransactionRepository, creditLots: creditLotRepository },
      })
    );

    expect(lotWrite).toHaveBeenCalledTimes(1);
    expect(stateAtLotWrite).toEqual({ rows: 1, balance: startingCredits + grantCredits });
    expect(await CreditLot.countDocuments({ ownerId: user.id })).toBe(0);
    expect(await ledgerRows()).toBe(1);
    expect(await userBalance(user.id)).toBe(startingCredits + grantCredits);
  });
});

describe('the credit balance cap on a real replica set', () => {
  const seedUserAt = async (currentCredits: number) => {
    const user = await seedUser();
    await User.updateOne({ _id: user.id }, { $set: { currentCredits } });
    return user.id;
  };
  const enforced = {
    db: { creditTransactions: creditTransactionRepository },
    creditHolderMethods: userRepository,
    balanceCap: 'enforce' as const,
  };
  const reward = (ownerId: string, id: string, credits: number) =>
    ({
      type: 'generic_add',
      ownerId,
      ownerType: CreditHolderType.User,
      credits,
      reason: 'referral_reward',
      description: 'Test reward',
      transactionId: id,
    }) as const;

  it('records the amount actually added, the requested amount and capped on a clamped row', async () => {
    const ownerId = await seedUserAt(USER_CREDIT_BALANCE_CAP - 30);

    const write = await creditService.addCreditsWithLedgerRow(reward(ownerId, 'cap:clamp', 100), enforced);

    expect(write.creditsAdded).toBe(30);
    expect(write.creditHolder.currentCredits).toBe(USER_CREDIT_BALANCE_CAP);
    expect(await userBalance(ownerId)).toBe(USER_CREDIT_BALANCE_CAP);
    const row = await CreditTransaction.findOne({ transactionId: 'cap:clamp' }).lean();
    expect(row).toMatchObject({ credits: 30, metadata: { requestedCredits: 100, capped: true } });
  });

  it('writes a zero row for a balance already at the cap, so a replay stays idempotent', async () => {
    const ownerId = await seedUserAt(USER_CREDIT_BALANCE_CAP);

    const write = await creditService.addCreditsWithLedgerRow(reward(ownerId, 'cap:full', 100), enforced);
    const replay = await creditService.addCreditsWithLedgerRow(reward(ownerId, 'cap:full', 100), enforced);

    expect(write.creditsAdded).toBe(0);
    expect(replay.creditTransactionId).toBeUndefined();
    expect(await CreditTransaction.find({ transactionId: 'cap:full' }).lean()).toEqual([
      expect.objectContaining({ credits: 0, metadata: { requestedCredits: 100, capped: true } }),
    ]);
    expect(await userBalance(ownerId)).toBe(USER_CREDIT_BALANCE_CAP);
  });

  it('never takes the balance past the cap under concurrent enforced additions', async () => {
    const start = USER_CREDIT_BALANCE_CAP - 250;
    const ownerId = await seedUserAt(start);

    const writes = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        creditService.addCreditsWithLedgerRow(reward(ownerId, `cap:race:${index}`, 100), enforced)
      )
    );

    expect(writes.reduce((sum, write) => sum + write.creditsAdded, 0)).toBe(250);
    expect(await userBalance(ownerId)).toBe(USER_CREDIT_BALANCE_CAP);
    const rows = await CreditTransaction.find({ transactionId: /^cap:race:/ }).lean();
    expect(rows).toHaveLength(8);
    expect(rows.reduce((sum, row) => sum + row.credits, 0)).toBe(250);
  });

  it('refuses an admin grant that crosses the cap and leaves nothing behind', async () => {
    const ownerId = await seedUserAt(1_600_000);

    await expect(
      creditService.addCreditsWithLedgerRow(reward(ownerId, 'cap:refuse', 100_000), {
        ...enforced,
        onBalanceCapExceeded: 'refuse',
      })
    ).rejects.toThrow(
      new CreditBalanceCapExceededError({
        ownerType: CreditHolderType.User,
        ownerId,
        balance: 1_600_000,
        cap: USER_CREDIT_BALANCE_CAP,
        requestedCredits: 100_000,
      }).message
    );

    expect(await CreditTransaction.countDocuments({ transactionId: 'cap:refuse' })).toBe(0);
    expect(await userBalance(ownerId)).toBe(1_600_000);
  });

  it('lands a purchase past the cap', async () => {
    const ownerId = await seedUserAt(USER_CREDIT_BALANCE_CAP);

    await expect(
      grantCreditPurchase({ userId: ownerId, paymentIntentId: 'pi_cap_test', credits: 10_000, amount: 600 })
    ).resolves.toBe('granted');

    expect(await userBalance(ownerId)).toBe(USER_CREDIT_BALANCE_CAP + 10_000);
    expect(await CreditTransaction.findOne({ stripePaymentIntentId: 'pi_cap_test' }).lean()).toMatchObject({
      type: 'purchase',
      credits: 10_000,
      status: CreditPurchaseStatus.Completed,
    });
  });
});

describe("the credit balance cap counts credits held by the user's agents", () => {
  const PARKED = 1_000_000;
  const enforced = {
    db: { creditTransactions: creditTransactionRepository },
    creditHolderMethods: userRepository,
    balanceCap: 'enforce' as const,
  };
  const reward = (ownerId: string, id: string, credits: number) =>
    ({
      type: 'generic_add',
      ownerId,
      ownerType: CreditHolderType.User,
      credits,
      reason: 'referral_reward',
      description: 'Test reward',
      transactionId: id,
    }) as const;
  const seedUserAt = async (currentCredits: number) => {
    const user = await seedUser();
    await User.updateOne({ _id: user.id }, { $set: { currentCredits } });
    return user.id;
  };
  const seedAgent = async (userId: string) =>
    (await Agent.create({ name: 'Parking agent', description: 'Cap fixture', userId, currentCredits: 0 })).id;
  const agentBalance = async (id: string) => (await Agent.findById(id).lean())?.currentCredits;

  it('does not let a user at the cap park credits in an agent, refill, and take them back past it', async () => {
    const userId = await seedUserAt(USER_CREDIT_BALANCE_CAP);
    const agentId = await seedAgent(userId);

    await transferCreditsToAgent(agentId, userId, PARKED);
    expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP - PARKED);

    // The room the move opened on the user is not real room: the agent still holds those credits.
    const refill = await creditService.addCreditsWithLedgerRow(reward(userId, 'park:refill', PARKED), enforced);
    expect(refill.creditsAdded).toBe(0);
    await expect(
      creditService.addCreditsWithLedgerRow(reward(userId, 'park:admin', PARKED), {
        ...enforced,
        onBalanceCapExceeded: 'refuse',
      })
    ).rejects.toThrow(
      `This user's balance is ${(USER_CREDIT_BALANCE_CAP - PARKED).toLocaleString('en-US')}, plus 1,000,000 held by their agents. The maximum is 1,666,667, so you can grant up to 0.`
    );

    await deleteAgent({ id: agentId }, userId);

    expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP);
  });

  it('clamps a grant to the room left once the balance and the agents are counted together', async () => {
    const userId = await seedUserAt(USER_CREDIT_BALANCE_CAP - 300_000);
    const agentId = await seedAgent(userId);
    await transferCreditsToAgent(agentId, userId, 100_000);

    const write = await creditService.addCreditsWithLedgerRow(reward(userId, 'park:partial', 500_000), enforced);

    expect(write.creditsAdded).toBe(300_000);
    expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP - 100_000);
    expect(await agentBalance(agentId)).toBe(100_000);
  });

  it('does not free cap room while deletion is returning the agent balance', async () => {
    const userId = await seedUserAt(USER_CREDIT_BALANCE_CAP);
    const agentId = await seedAgent(userId);
    await transferCreditsToAgent(agentId, userId, PARKED);

    let releaseClaim!: () => void;
    let notifyClaimed!: () => void;
    const claimReleased = new Promise<void>(resolve => {
      releaseClaim = resolve;
    });
    const claimed = new Promise<void>(resolve => {
      notifyClaimed = resolve;
    });
    const originalClaim = agentRepository.claimCredits.bind(agentRepository);
    vi.spyOn(agentRepository, 'claimCredits').mockImplementationOnce(async agentId => {
      const credits = await originalClaim(agentId);
      notifyClaimed();
      await claimReleased;
      return credits;
    });

    const deletion = deleteAgent({ id: agentId }, userId);
    try {
      await claimed;
      const refill = await creditService.addCreditsWithLedgerRow(reward(userId, 'park:during-delete', 100), enforced);
      releaseClaim();
      await deletion;

      expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP);
      expect(refill.creditsAdded).toBe(0);
    } finally {
      releaseClaim();
      await deletion;
    }
  });

  it('keeps claimed credits in the agent if returning them fails', async () => {
    const userId = await seedUserAt(USER_CREDIT_BALANCE_CAP);
    const agentId = await seedAgent(userId);
    await transferCreditsToAgent(agentId, userId, PARKED);
    vi.spyOn(userRepository, 'incrementCredits').mockRejectedValueOnce(new Error('credit return failed'));

    await expect(deleteAgent({ id: agentId }, userId)).rejects.toThrow('credit return failed');

    expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP - PARKED);
    expect(await agentBalance(agentId)).toBe(PARKED);
    expect(await CreditTransaction.countDocuments({ type: 'received_credit', senderId: agentId })).toBe(0);
  });

  it('returns credits only once for overlapping deletions', async () => {
    const userId = await seedUserAt(USER_CREDIT_BALANCE_CAP);
    const agentId = await seedAgent(userId);
    await transferCreditsToAgent(agentId, userId, PARKED);

    await Promise.all([deleteAgent({ id: agentId }, userId), deleteAgent({ id: agentId }, userId)]);

    expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP);
    expect(await Agent.findById(agentId).lean()).toBeNull();
    expect(await CreditTransaction.countDocuments({ type: 'received_credit', senderId: agentId })).toBe(1);
    expect(await CreditTransaction.countDocuments({ type: 'transfer_credit', ownerId: agentId })).toBe(1);
  });

  it('rolls back the credit return and debit when deleting the agent fails', async () => {
    const userId = await seedUserAt(USER_CREDIT_BALANCE_CAP);
    const agentId = await seedAgent(userId);
    await transferCreditsToAgent(agentId, userId, PARKED);
    vi.spyOn(agentRepository, 'delete').mockRejectedValueOnce(new Error('agent deletion failed'));

    await expect(deleteAgent({ id: agentId }, userId)).rejects.toThrow('agent deletion failed');

    expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP - PARKED);
    expect(await agentBalance(agentId)).toBe(PARKED);
    expect(await CreditTransaction.countDocuments({ type: 'received_credit', senderId: agentId })).toBe(0);
    expect(await CreditTransaction.countDocuments({ type: 'transfer_credit', ownerId: agentId })).toBe(0);
  });

  it('ignores the agents of other users and behaves as before for a user with none', async () => {
    const userId = await seedUserAt(USER_CREDIT_BALANCE_CAP - 30);
    const otherId = await seedUserAt(0);
    await Agent.updateOne({ _id: await seedAgent(otherId) }, { $set: { currentCredits: PARKED } });

    const write = await creditService.addCreditsWithLedgerRow(reward(userId, 'park:none', 100), enforced);

    expect(write.creditsAdded).toBe(30);
    expect(await userBalance(userId)).toBe(USER_CREDIT_BALANCE_CAP);
  });
});
