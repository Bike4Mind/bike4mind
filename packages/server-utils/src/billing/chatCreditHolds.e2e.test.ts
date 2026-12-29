import type { ICreditTransactionRepository, IOrganizationDocument, IUserDocument } from '@bike4mind/common';
import {
  Organization,
  organizationRepository,
  PendingCreditHoldModel,
  pendingCreditHoldRepository,
  User,
  userRepository,
} from '@bike4mind/database';
import type { ILogger } from '@bike4mind/observability';
import mongoose, { Types } from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveChatPayer, type ChatPayerDeps } from '@bike4mind/services/llm';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { CHAT_CREDIT_HOLD_TTL_MS, chatCreditHolds } from './chatCreditHolds';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const STARTING_CREDITS = 100;
const HELD = 30;

let server: MongoMemoryReplSet;

beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await Promise.all([
    User.createCollection(),
    Organization.createCollection(),
    PendingCreditHoldModel.createCollection(),
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([
    User.collection.deleteMany({}),
    Organization.collection.deleteMany({}),
    PendingCreditHoldModel.collection.deleteMany({}),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const lostReply = () =>
  Object.assign(new Error('connection timed out'), {
    name: 'MongoNetworkTimeoutError',
    errorLabels: ['UnknownTransactionCommitResult'],
  });

/** The next transaction commits, then its reply is lost. */
function loseNextReply() {
  const transaction = mongoose.connection.transaction.bind(mongoose.connection);
  return vi.spyOn(mongoose.connection, 'transaction').mockImplementationOnce(async (fn, options) => {
    await transaction(fn, options);
    throw lostReply();
  });
}

describe.each(['user', 'organization'] as const)('chat credit hold on a %s balance', kind => {
  async function arrange() {
    const userId = new Types.ObjectId();
    const organizationId = new Types.ObjectId();
    await User.collection.insertOne({ _id: userId, currentCredits: STARTING_CREDITS });
    await Organization.collection.insertOne({ _id: organizationId, currentCredits: STARTING_CREDITS });
    const deps: ChatPayerDeps = {
      user: { id: userId.toHexString(), currentCredits: STARTING_CREDITS } as IUserDocument,
      organization:
        kind === 'organization'
          ? ({ id: organizationId.toHexString(), currentCredits: STARTING_CREDITS } as IOrganizationDocument)
          : null,
      db: {
        users: userRepository,
        organizations: organizationRepository,
        chatCreditHolds,
        creditTransactions: {} as ICreditTransactionRepository,
        newAccountSpendCap: {} as ChatPayerDeps['db']['newAccountSpendCap'],
      },
      logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as ILogger,
    };
    const creditsOf = {
      user: async () => (await User.collection.findOne({ _id: userId }))?.currentCredits,
      organization: async () => (await Organization.collection.findOne({ _id: organizationId }))?.currentCredits,
    };
    return {
      payer: resolveChatPayer(deps),
      /** Another turn of the same payer. */
      holdOnce: (credits: number) => resolveChatPayer(deps).holdCredits(credits),
      balance: creditsOf[kind],
      otherBalance: creditsOf[kind === 'user' ? 'organization' : 'user'],
    };
  }

  const openHolds = () => PendingCreditHoldModel.countDocuments({ settledAt: { $exists: false } });
  const afterExpiry = () => new Date(Date.now() + CHAT_CREDIT_HOLD_TTL_MS + 1000);

  it('moves the balance and records the hold together', async () => {
    const { payer, balance, otherBalance } = await arrange();

    await expect(payer.holdCredits(HELD)).resolves.toMatchObject({ currentCredits: STARTING_CREDITS - HELD });

    expect(await balance()).toBe(STARTING_CREDITS - HELD);
    expect(await otherBalance()).toBe(STARTING_CREDITS);
    expect(await openHolds()).toBe(1);
  });

  it('returns a hold that committed but whose reply was lost, exactly once', async () => {
    const { payer, balance } = await arrange();
    loseNextReply();

    await expect(payer.holdCredits(HELD)).rejects.toThrow('connection timed out');
    await payer.returnHeldCredits();

    expect(await balance()).toBe(STARTING_CREDITS);
    expect(await pendingCreditHoldRepository.findExpired(afterExpiry(), 10)).toEqual([]);
  });

  it('leaves the hold for the sweep when the database is still down for the return', async () => {
    const { payer, balance } = await arrange();
    loseNextReply().mockRejectedValueOnce(new Error('still down'));

    await expect(payer.holdCredits(HELD)).rejects.toThrow('connection timed out');

    expect(await balance()).toBe(STARTING_CREDITS - HELD);
    expect(await pendingCreditHoldRepository.findExpired(new Date(), 10)).toEqual([]);
    expect(await pendingCreditHoldRepository.findExpired(afterExpiry(), 10)).toMatchObject([
      { reservedCredits: HELD, ownerType: kind === 'user' ? 'User' : 'Organization' },
    ]);
  });

  it('refunds nothing when the hold never applied', async () => {
    const { payer, balance } = await arrange();
    vi.spyOn(pendingCreditHoldRepository, 'record').mockRejectedValueOnce(lostReply());

    await expect(payer.holdCredits(HELD)).rejects.toThrow('connection timed out');
    await payer.returnHeldCredits();

    expect(await balance()).toBe(STARTING_CREDITS);
    expect(await openHolds()).toBe(0);
  });

  it('settles once when the settlement reply is lost', async () => {
    const { payer, balance } = await arrange();
    await payer.holdCredits(HELD);
    loseNextReply();

    await expect(payer.settleHeldCredits(20, 10)).resolves.toMatchObject({ currentCredits: STARTING_CREDITS - 20 });
    await payer.returnHeldCredits();

    expect(await balance()).toBe(STARTING_CREDITS - 20);
    expect(await openHolds()).toBe(0);
  });

  it('charges the turn in full, once, when the sweep returned the hold first', async () => {
    const { payer, balance } = await arrange();
    await payer.holdCredits(HELD);
    const [expired] = await pendingCreditHoldRepository.findExpired(afterExpiry(), 1);
    await pendingCreditHoldRepository.claimExpired(expired.id, afterExpiry());
    await (kind === 'user' ? userRepository : organizationRepository).incrementCredits(expired.ownerId, HELD);

    const telemetry = vi.spyOn(console, 'info').mockImplementation(() => {});

    await payer.settleHeldCredits(20, 10);

    expect(await balance()).toBe(STARTING_CREDITS - 20);
    expect(telemetry.mock.calls.flat().filter(line => String(line).includes('"SettlementsAfterSweep":1'))).toHaveLength(
      1
    );
  });

  it('keeps the hold open when a settlement rolls back', async () => {
    const { payer, balance } = await arrange();
    await payer.holdCredits(HELD);
    const holders = kind === 'user' ? userRepository : organizationRepository;
    const failing = vi.spyOn(holders, 'incrementCredits').mockRejectedValue(new Error('settle failed'));

    await expect(payer.settleHeldCredits(20, 10)).rejects.toThrow('settle failed');
    failing.mockRestore();
    expect(await openHolds()).toBe(1);

    await payer.returnHeldCredits();
    expect(await balance()).toBe(STARTING_CREDITS);
  });

  it('does not repeat the full charge when its reply is lost after the sweep returned the hold', async () => {
    const { payer, balance } = await arrange();
    await payer.holdCredits(HELD);
    const [expired] = await pendingCreditHoldRepository.findExpired(afterExpiry(), 1);
    await pendingCreditHoldRepository.claimExpired(expired.id, afterExpiry());
    await (kind === 'user' ? userRepository : organizationRepository).incrementCredits(expired.ownerId, HELD);
    loseNextReply();

    await expect(payer.settleHeldCredits(20, 10)).rejects.toThrow('connection timed out');

    expect(await balance()).toBe(STARTING_CREDITS - 20);
  });

  it('keeps the held credits as the charge when the settlement failed', async () => {
    const { payer, balance } = await arrange();
    await payer.holdCredits(HELD);
    const holders = kind === 'user' ? userRepository : organizationRepository;
    const failing = vi.spyOn(holders, 'incrementCredits').mockRejectedValue(new Error('settle failed'));
    await expect(payer.settleHeldCredits(20, 10)).rejects.toThrow('settle failed');
    failing.mockRestore();

    await payer.keepHeldCredits();
    await payer.returnHeldCredits();

    expect(await balance()).toBe(STARTING_CREDITS - HELD);
    expect(await pendingCreditHoldRepository.findExpired(afterExpiry(), 10)).toEqual([]);
  });

  it('expires a hold one hour after it was taken', async () => {
    const { payer } = await arrange();
    const before = Date.now();
    await payer.holdCredits(HELD);
    const after = Date.now();

    const row = await PendingCreditHoldModel.findOne({});
    expect(row?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(row?.expiresAt.getTime()).toBeLessThanOrEqual(after + 3_600_000);
  });

  it('takes every hold when turns of one balance start together', async () => {
    const { holdOnce, balance } = await arrange();

    await Promise.all(Array.from({ length: 5 }, () => holdOnce(10)));

    expect(await balance()).toBe(STARTING_CREDITS - 50);
    expect(await openHolds()).toBe(5);
  });
});
