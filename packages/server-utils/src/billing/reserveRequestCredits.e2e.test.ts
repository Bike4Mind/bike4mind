import {
  CreditHolderType,
  getQuestErrorCode,
  type CompletionRunAttribution,
  type IUserDocument,
} from '@bike4mind/common';
import {
  DelegatedItemModel,
  delegatedItemRepository,
  CompletionRunModel,
  completionRunRepository,
  CreditTransaction,
  Organization,
  PendingCreditHoldModel,
  User,
  creditTransactionRepository,
  pendingCreditHoldRepository,
  userRepository,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import mongoose, { Types } from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';

const acknowledgement = vi.hoisted(() => ({ loseNextCommit: false }));
vi.mock('@bike4mind/database', async importOriginal => {
  const database = await importOriginal<typeof import('@bike4mind/database')>();
  return {
    ...database,
    withTransaction: async <T>(callback: () => Promise<T>): Promise<T> => {
      const result = await database.withTransaction(callback);
      if (acknowledgement.loseNextCommit) {
        acknowledgement.loseNextCommit = false;
        throw new Error('commit succeeded, acknowledgement lost');
      }
      return result;
    },
  };
});

import { reserveRequestCredits } from './reserveRequestCredits';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: MongoMemoryReplSet;
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger;
const ledger = { type: 'sound_effects_usage', sessionId: 'integration', model: 'test', source: 'api' } as const;

beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await Promise.all([
    DelegatedItemModel.createCollection(),
    User.createCollection(),
    Organization.createCollection(),
    PendingCreditHoldModel.createCollection(),
    CreditTransaction.createCollection(),
    CompletionRunModel.createCollection(),
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  acknowledgement.loseNextCommit = false;
  await Promise.all([
    DelegatedItemModel.collection.deleteMany({}),
    User.collection.deleteMany({}),
    Organization.collection.deleteMany({}),
    PendingCreditHoldModel.collection.deleteMany({}),
    CreditTransaction.collection.deleteMany({}),
    CompletionRunModel.collection.deleteMany({}),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

async function caller(currentCredits = 100) {
  const id = new Types.ObjectId();
  await User.collection.insertOne({ _id: id, currentCredits });
  const user = { id: id.toHexString(), organizationId: null } as IUserDocument;
  return {
    req: { user, headers: {}, logger },
    balance: async () => (await User.collection.findOne({ _id: id }))?.currentCredits,
  };
}

describe('request credit hold transactions against a replica set', () => {
  it('rolls the debit and pending record back when recording fails after its write', async () => {
    const { req, balance } = await caller();
    const record = pendingCreditHoldRepository.record.bind(pendingCreditHoldRepository);
    vi.spyOn(pendingCreditHoldRepository, 'record').mockImplementationOnce(async (...args) => {
      await record(...args);
      throw new Error('record interrupted');
    });

    await expect(
      reserveRequestCredits({ req, requiredCredits: 10, enforceCredits: true, featureLabel: 'test' })
    ).rejects.toThrow('record interrupted');
    expect(await balance()).toBe(100);
    expect(await PendingCreditHoldModel.countDocuments()).toBe(0);
  });

  it('rolls claim and refund back together, allowing a later refund', async () => {
    const { req, balance } = await caller();
    const reservation = await reserveRequestCredits({
      req,
      requiredCredits: 10,
      enforceCredits: true,
      featureLabel: 'test',
    });
    const increment = userRepository.incrementCredits.bind(userRepository);
    vi.spyOn(userRepository, 'incrementCredits').mockImplementationOnce(async (...args) => {
      await increment(...args);
      throw new Error('refund interrupted');
    });

    await reservation.refund();
    expect(await balance()).toBe(90);
    expect(await PendingCreditHoldModel.countDocuments({ settledAt: { $exists: false } })).toBe(1);
    await reservation.refund();
    expect(await balance()).toBe(100);
    expect(await PendingCreditHoldModel.countDocuments()).toBe(0);
  });

  it('keeps an unsettled recoverable hold when every ledger write fails after insertion', async () => {
    const { req, balance } = await caller();
    const reservation = await reserveRequestCredits({
      req,
      requiredCredits: 10,
      enforceCredits: true,
      featureLabel: 'test',
    });
    const create = creditTransactionRepository.createTransaction.bind(creditTransactionRepository);
    vi.spyOn(creditTransactionRepository, 'createTransaction').mockImplementation(async (...args) => {
      await create(...args);
      throw new Error('ledger interrupted');
    });

    expect(await reservation.settle(2, ledger)).toBe(0);
    expect(await balance()).toBe(90);
    expect(await CreditTransaction.countDocuments()).toBe(0);
    expect(await PendingCreditHoldModel.countDocuments({ settledAt: { $exists: false } })).toBe(1);
    await reservation.refund();
    expect(await balance()).toBe(100);
  });

  it('reconciles a lost commit acknowledgement without refunding or writing the ledger twice', async () => {
    const { req, balance } = await caller();
    const reservation = await reserveRequestCredits({
      req,
      requiredCredits: 10,
      enforceCredits: true,
      featureLabel: 'test',
    });
    acknowledgement.loseNextCommit = true;

    expect(await reservation.settle(2, ledger)).toBe(2);
    expect(await balance()).toBe(98);
    expect(await reservation.settle(2, ledger)).toBe(2);
    await reservation.refund();
    expect(await balance()).toBe(98);
    expect(await CreditTransaction.countDocuments()).toBe(1);
    expect(await PendingCreditHoldModel.countDocuments({ settledCredits: 2 })).toBe(1);
  });

  it('rolls organization balance and member usage back with a failed ledger write, then settles once', async () => {
    const { req, balance } = await caller();
    const organizationId = new Types.ObjectId();
    await Organization.collection.insertOne({
      _id: organizationId,
      userId: req.user.id,
      currentCredits: 100,
      userDetails: [{ id: req.user.id, usedCredits: 0 }],
    });
    const reservation = await reserveRequestCredits({
      req: { ...req, user: { ...req.user, organizationId: organizationId.toHexString() } },
      requiredCredits: 10,
      enforceCredits: true,
      featureLabel: 'test',
    });
    const create = creditTransactionRepository.createTransaction.bind(creditTransactionRepository);
    const write = vi.spyOn(creditTransactionRepository, 'createTransaction').mockImplementation(async (...args) => {
      await create(...args);
      throw new Error('ledger interrupted');
    });

    expect(await reservation.settle(2, ledger)).toBe(0);
    const failed = await Organization.collection.findOne({ _id: organizationId });
    expect(failed?.currentCredits).toBe(90);
    expect(failed?.userDetails?.[0]?.usedCredits).toBe(0);
    expect(await CreditTransaction.countDocuments()).toBe(0);
    expect(await PendingCreditHoldModel.countDocuments({ settledAt: { $exists: false } })).toBe(1);

    write.mockRestore();
    expect(await reservation.settle(2, ledger)).toBe(2);
    expect(await reservation.settle(2, ledger)).toBe(2);
    const settled = await Organization.collection.findOne({ _id: organizationId });
    expect(settled?.currentCredits).toBe(98);
    expect(settled?.userDetails?.[0]?.usedCredits).toBe(2);
    expect(await balance()).toBe(100);
    expect(await CreditTransaction.countDocuments()).toBe(1);
  });

  it('reconciles a zero-credit settlement after a lost acknowledgement', async () => {
    const { req, balance } = await caller();
    const reservation = await reserveRequestCredits({
      req,
      requiredCredits: 1,
      enforceCredits: true,
      featureLabel: 'test',
    });
    acknowledgement.loseNextCommit = true;

    expect(await reservation.settle(0, ledger)).toBe(0);
    expect(await balance()).toBe(100);
    expect(await reservation.settle(0, ledger)).toBe(0);
    expect(await balance()).toBe(100);
    expect(await CreditTransaction.countDocuments()).toBe(0);
    expect(await PendingCreditHoldModel.countDocuments({ settledCredits: 0 })).toBe(1);
  });

  it('commits either settlement or refund when they race, without returning credits twice', async () => {
    const { req, balance } = await caller();
    const reservation = await reserveRequestCredits({
      req,
      requiredCredits: 10,
      enforceCredits: true,
      featureLabel: 'test',
    });

    const [charged] = await Promise.all([reservation.settle(2, ledger), reservation.refund()]);

    expect([0, 2]).toContain(charged);
    expect(await balance()).toBe(100 - charged);
    expect(await CreditTransaction.countDocuments()).toBe(charged === 0 ? 0 : 1);
    expect(await PendingCreditHoldModel.countDocuments({ settledAt: { $exists: false } })).toBe(0);
  });

  it('rolls the run claim back when the balance hold is refused', async () => {
    const { req, balance } = await caller(10);
    const created = await completionRunRepository.create({
      userId: req.user.id,
      ownerType: CreditHolderType.User,
      ownerId: req.user.id,
      budgetCredits: 50,
    });
    const run: CompletionRunAttribution = { runId: created.runId, role: 'worker', purpose: 'tool' };

    const refusal = await reserveRequestCredits({
      req,
      requiredCredits: 40,
      enforceCredits: true,
      featureLabel: 'test',
      run,
    }).catch((error: unknown) => error);

    expect(getQuestErrorCode(refusal)).toBe('insufficient_credits');
    expect(await balance()).toBe(10);
    expect((await completionRunRepository.findById(created.runId))?.committedCredits).toBe(0);
    expect(await PendingCreditHoldModel.countDocuments()).toBe(0);
  });
});

describe('delegation admission preserves the paid reservation transaction', () => {
  async function owned() {
    const { req, balance } = await caller();
    const item = await delegatedItemRepository.create({
      userId: req.user.id,
      intent: 'Summarize',
      url: null,
      text: 'words',
      fileIds: [],
    });
    const id = item._id.toHexString();
    const now = new Date();
    await delegatedItemRepository.claim(id, now, 180_000, 'A');
    return { id, req, balance, now };
  }
  it('refuses stale admission before any real hold or debit and preserves free-path ownership checks', async () => {
    const { id, req, balance, now } = await owned();
    await delegatedItemRepository.claim(id, new Date(now.getTime() + 180_000), 180_000, 'B');
    const admit = async (session?: mongoose.mongo.ClientSession) => {
      if (!(await delegatedItemRepository.fenceClaim(id, 'A', new Date(now.getTime() + 180_001), session)))
        throw new Error('lost owner');
    };
    for (const enforceCredits of [true, false]) {
      await expect(
        reserveRequestCredits({ req, enforceCredits, requiredCredits: 10, featureLabel: 'test', admit })
      ).rejects.toThrow('lost owner');
    }
    expect(await balance()).toBe(100);
    expect(await PendingCreditHoldModel.countDocuments()).toBe(0);
  });
  it('rolls admission and balance back if recording fails, then permits refund after ownership is lost', async () => {
    const { id, req, balance, now } = await owned();
    const admit = async (session?: mongoose.mongo.ClientSession) => {
      expect(session?.inTransaction()).toBe(true);
      if (!(await delegatedItemRepository.fenceClaim(id, 'A', now, session))) throw new Error('lost owner');
    };
    const record = pendingCreditHoldRepository.record.bind(pendingCreditHoldRepository);
    vi.spyOn(pendingCreditHoldRepository, 'record').mockImplementationOnce(async (...args) => {
      await record(...args);
      throw new Error('pending write interrupted');
    });
    await expect(
      reserveRequestCredits({ req, enforceCredits: true, requiredCredits: 10, featureLabel: 'test', admit })
    ).rejects.toThrow('pending write interrupted');
    expect((await delegatedItemRepository.findById(id))?.claimWriteVersion).toBe(0);
    expect(await balance()).toBe(100);
    expect(await PendingCreditHoldModel.countDocuments()).toBe(0);
    const reservation = await reserveRequestCredits({
      req,
      enforceCredits: true,
      requiredCredits: 10,
      featureLabel: 'test',
      admit,
    });
    expect(await balance()).toBe(90);
    expect((await delegatedItemRepository.findById(id))?.claimWriteVersion).toBe(1);
    await delegatedItemRepository.claim(id, new Date(now.getTime() + 180_000), 180_000, 'B');
    await reservation.refund();
    await reservation.refund();
    expect(await balance()).toBe(100);
  });
});

describe('the account a web request selects, against real balances', () => {
  /** A user whose home org holds no credits, who also belongs to a funded second org. */
  async function member() {
    const userId = new Types.ObjectId();
    const [homeOrgId, otherOrgId, foreignOrgId] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
    const organization = (_id: Types.ObjectId, currentCredits: number, members: Types.ObjectId[]) => ({
      _id,
      name: `org-${_id.toHexString()}`,
      userId: new Types.ObjectId().toHexString(),
      currentCredits,
      users: members.map(id => ({ userId: id.toHexString(), permissions: ['read'] })),
      groups: [],
    });
    await Organization.collection.insertMany([
      organization(homeOrgId, 0, [userId]),
      organization(otherOrgId, 100, [userId]),
      organization(foreignOrgId, 100, []),
    ]);
    await User.collection.insertOne({ _id: userId, currentCredits: 100, organizationId: homeOrgId.toHexString() });
    const user = {
      id: userId.toHexString(),
      organizationId: homeOrgId.toHexString(),
      groups: [],
    } as unknown as IUserDocument;
    return {
      ids: { home: homeOrgId.toHexString(), other: otherOrgId.toHexString(), foreign: foreignOrgId.toHexString() },
      balances: async () => {
        const credits = async (id: Types.ObjectId) =>
          (await Organization.collection.findOne({ _id: id }))?.currentCredits;
        return {
          personal: (await User.collection.findOne({ _id: userId }))?.currentCredits,
          home: await credits(homeOrgId),
          other: await credits(otherOrgId),
          foreign: await credits(foreignOrgId),
        };
      },
      spend: async (headers: Record<string, string>) => {
        const reservation = await reserveRequestCredits({
          req: { user, logger, headers },
          requiredCredits: 30,
          enforceCredits: true,
          featureLabel: 'test',
        });
        await reservation.settle(10, ledger);
      },
    };
  }

  it('spends personal credits when Personal is selected and the home org has none', async () => {
    const { spend, balances } = await member();
    await spend({ 'x-billing-account': 'personal' });
    expect(await balances()).toEqual({ personal: 90, home: 0, other: 100, foreign: 100 });
  });

  it('spends the selected non-home org', async () => {
    const { spend, balances, ids } = await member();
    await spend({ 'x-billing-account': ids.other });
    expect(await balances()).toEqual({ personal: 100, home: 0, other: 90, foreign: 100 });
  });

  it('refuses an org the caller does not belong to and moves no balance', async () => {
    const { spend, balances, ids } = await member();
    await expect(spend({ 'x-billing-account': ids.foreign })).rejects.toMatchObject({ statusCode: 403 });
    expect(await balances()).toEqual({ personal: 100, home: 0, other: 100, foreign: 100 });
  });

  it('still bills the home org when the request names no account, without switching payer on an empty one', async () => {
    const { spend, balances } = await member();
    await expect(spend({})).rejects.toMatchObject({ statusCode: 422 });
    expect(await balances()).toEqual({ personal: 100, home: 0, other: 100, foreign: 100 });
  });
});
