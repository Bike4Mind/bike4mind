import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { CreditHolderType } from '@bike4mind/common';
import { User } from '../models/auth/UserModel';
import { Organization } from '../models/infra/admin/OrganizationModel';
import { UsageEvent, usageEventRepository } from '../models/billing/UsageEventModel';
import { CreditLot } from '../models/billing/CreditLotModel';
import { CreditTransaction } from '../models/billing/CreditTransactionModel';
import { settleAutoIndexBuilds } from '../__test__/createMongoServer';
import { loadCreditHolderFundingSnapshot } from '../models/billing/creditHolderFundingSnapshot';
import { recordTranscriptionUsage, type TranscriptionUsageFact } from './recordTranscriptionUsage';

let database: MongoMemoryReplSet;
let userId: string;
const event = (creditsCharged = 2): TranscriptionUsageFact => ({
  requestId: 'transcribe-request',
  sessionId: 'transcribe-request',
  userId,
  ownerId: userId,
  ownerType: CreditHolderType.User,
  feature: 'transcription',
  provider: 'openai',
  model: 'openai',
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  units: 1,
  costUsd: 0.01,
  creditsCharged,
  status: 'ok',
});
const record = (value = event(), remainingTimeInMillis = () => 10_000) =>
  recordTranscriptionUsage({ event: value, remainingTimeInMillis });

beforeAll(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await UsageEvent.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Organization.deleteMany({}),
    UsageEvent.deleteMany({}),
    CreditLot.deleteMany({}),
    CreditTransaction.deleteMany({}),
  ]);
  userId = new mongoose.Types.ObjectId().toHexString();
  await User.collection.insertOne({ _id: new mongoose.Types.ObjectId(userId), currentCredits: 8 });
});

describe('bounded transcription receipts', () => {
  it.each([0, 2])('matches the existing repository without changing balances for charge %s', async credits => {
    const facts = event(credits);
    await usageEventRepository.record(facts);
    expect(await record(facts)).toEqual({ status: 'recorded' });
    const rows = await UsageEvent.find({ userId }).lean();
    const normalize = (row: unknown) =>
      JSON.parse(
        JSON.stringify(row, (key, value) =>
          ['_id', '__v', 'id', 'createdAt', 'updatedAt'].includes(key) ? undefined : value
        )
      );
    expect(normalize(rows[1])).toEqual(normalize(rows[0]));
    for (const key of ['apiKeyId', 'source', 'amount', 'writtenOffCredits']) expect(rows[1]).not.toHaveProperty(key);
    expect((await User.findById(userId).lean())!.currentCredits).toBe(8);
    expect(await CreditTransaction.countDocuments()).toBe(0);
  });

  it('preserves funding allocation from all lots including settled lots', async () => {
    await CreditLot.collection.insertMany([
      {
        ownerId: userId,
        ownerType: CreditHolderType.User,
        amount: 5,
        consumedAssigned: 0,
        expiresAt: new Date('2020-01-01'),
        source: 'pack',
        fundingSource: 'purchased',
        settledAt: new Date(),
      },
      {
        ownerId: userId,
        ownerType: CreditHolderType.User,
        amount: 10,
        consumedAssigned: 0,
        expiresAt: new Date('2040-01-01'),
        source: 'pack',
        fundingSource: 'purchased',
      },
    ]);
    const existing = await usageEventRepository.record(event());
    expect(await record()).toEqual({ status: 'recorded' });
    const rows = await UsageEvent.find({ userId }).lean();
    expect(rows[1].fundingBreakdown).toEqual(existing!.fundingBreakdown);
    expect(rows[1].fundingBreakdown).toEqual({ granted: 0, purchased: 2, subscription: 0, unknown: 0 });
  });

  it('keeps the settled organization after membership changes', async () => {
    const ownerId = new mongoose.Types.ObjectId().toHexString();
    await Organization.collection.insertOne({ _id: new mongoose.Types.ObjectId(ownerId), currentCredits: 7 });
    expect(await record({ ...event(), ownerId, ownerType: CreditHolderType.Organization })).toEqual({
      status: 'recorded',
    });
    expect((await UsageEvent.findOne().lean())!.ownerId).toBe(ownerId);
    expect((await Organization.findById(ownerId).lean())!.currentCredits).toBe(7);
  });

  it.each([0, -1, NaN, Infinity, 3999])('performs no database work for unavailable budget %s', async budget => {
    const startSession = vi.spyOn(mongoose.connection.getClient(), 'startSession');
    const find = vi.spyOn(mongoose.mongo.Collection.prototype, 'find');
    expect(await record(event(), () => budget)).toEqual({ status: 'skipped', reason: 'insufficient_time' });
    expect(startSession).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it('rejects non-transcription and extra accounting facts', async () => {
    expect(await record({ ...event(), feature: 'chat' } as unknown as TranscriptionUsageFact)).toMatchObject({
      status: 'skipped',
      reason: 'invalid_usage',
    });
    expect(await record({ ...event(), amount: 99 } as unknown as TranscriptionUsageFact)).toMatchObject({
      status: 'skipped',
      reason: 'invalid_usage',
    });
  });

  it.each(['deletedAt', 'deletion.purgeStartedAt', 'accountFilePurge.startedAt'])(
    'cannot recreate a receipt after %s',
    async field => {
      await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(userId) }, { $set: { [field]: new Date() } });
      expect(await record()).toEqual({ status: 'skipped', reason: 'owner_unavailable' });
      expect(await UsageEvent.countDocuments()).toBe(0);
    }
  );

  it('does not insert after a stalled funding lookup resumes beyond the deadline', async () => {
    const original = mongoose.mongo.Collection.prototype.find;
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    vi.spyOn(mongoose.mongo.Collection.prototype, 'find').mockImplementation(function (
      ...args: Parameters<typeof original>
    ) {
      if (this.collectionName === CreditLot.collection.name)
        return {
          sort: () => ({
            toArray: async () => {
              await gate;
              return [];
            },
          }),
        } as unknown as ReturnType<typeof original>;
      return original.apply(this, args);
    });
    expect(await record()).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    release();
    await new Promise(r => setTimeout(r, 30));
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it('does not repeat an uncertain commit', async () => {
    const client = mongoose.connection.getClient();
    const original = client.startSession.bind(client);
    let commits = 0;
    vi.spyOn(client, 'startSession').mockImplementation((...args) => {
      const session = original(...args);
      const commit = session.commitTransaction.bind(session);
      session.commitTransaction = async () => {
        commits++;
        await commit();
        throw new Error('lost acknowledgement');
      };
      return session;
    });
    expect(await record()).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(commits).toBe(1);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });
});

describe('recorder failure boundaries', () => {
  it('records unstamped funding after a quick lookup failure', async () => {
    vi.spyOn(mongoose.mongo.Collection.prototype, 'find').mockImplementation(() => {
      throw new Error('lookup unavailable');
    });
    expect(await record()).toEqual({ status: 'recorded' });
    vi.restoreAllMocks();
    expect((await UsageEvent.findOne().lean())!).not.toHaveProperty('fundingBreakdown');
  });
  it('skips funding for a zero charge', async () => {
    const find = vi.spyOn(mongoose.mongo.Collection.prototype, 'find');
    expect(await record(event(0))).toEqual({ status: 'recorded' });
    expect(find).not.toHaveBeenCalled();
  });
  it('rejects a deleted settled organization without switching to the actor', async () => {
    const ownerId = new mongoose.Types.ObjectId().toHexString();
    await Organization.collection.insertOne({
      _id: new mongoose.Types.ObjectId(ownerId),
      deletedAt: new Date(),
      currentCredits: 7,
    });
    expect(await record({ ...event(), ownerId, ownerType: CreditHolderType.Organization })).toEqual({
      status: 'skipped',
      reason: 'owner_unavailable',
    });
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
  it.each(['commitTransaction', 'endSession'] as const)('bounds caller wait for stalled %s', async method => {
    const client = mongoose.connection.getClient();
    const original = client.startSession.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let calls = 0;
    vi.spyOn(client, 'startSession').mockImplementation((...args) => {
      const session = original(...args);
      const operation = session[method].bind(session);
      session[method] = async () => {
        calls++;
        await gate;
        await operation();
      };
      return session;
    });
    const started = performance.now();
    expect(await record()).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(performance.now() - started).toBeLessThan(2500);
    release();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(calls).toBe(1);
  });
});

it('starts session cleanup even when transaction abort stalls', async () => {
  await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(userId) }, { $set: { deletedAt: new Date() } });
  const client = mongoose.connection.getClient();
  const start = client.startSession.bind(client);
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let cleanupStarted = false;
  vi.spyOn(client, 'startSession').mockImplementation((...args) => {
    const session = start(...args);
    const abort = session.abortTransaction.bind(session);
    const end = session.endSession.bind(session);
    session.abortTransaction = async () => {
      await gate;
      await abort();
    };
    session.endSession = async () => {
      cleanupStarted = true;
      await end();
    };
    return session;
  });
  expect(await record()).toEqual({ status: 'unknown', reason: 'persistence_failed' });
  expect(cleanupStarted).toBe(true);
  release();
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(await UsageEvent.countDocuments()).toBe(0);
});

it('never commits a late insert after its caller deadline', async () => {
  const original = mongoose.mongo.Collection.prototype.insertOne;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  vi.spyOn(mongoose.mongo.Collection.prototype, 'insertOne').mockImplementation(async function (
    ...args: Parameters<typeof original>
  ) {
    if (this.collectionName === UsageEvent.collection.name) await gate;
    return original.apply(this, args);
  });
  const client = mongoose.connection.getClient();
  const start = client.startSession.bind(client);
  let commits = 0;
  vi.spyOn(client, 'startSession').mockImplementation((...args) => {
    const session = start(...args);
    const commit = session.commitTransaction.bind(session);
    session.commitTransaction = async () => {
      commits++;
      await commit();
    };
    return session;
  });
  expect(await record()).toEqual({ status: 'unknown', reason: 'persistence_failed' });
  release();
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(commits).toBe(0);
  expect(await UsageEvent.countDocuments()).toBe(0);
});

const boundedRead = () => ({ signal: new AbortController().signal, maxTimeMS: 500, assertActive: () => {} });

it('preserves mixed funding and expiry-only order including expired and settled lots', async () => {
  await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(userId) }, { $set: { currentCredits: 4 } });
  await CreditLot.collection.insertMany([
    {
      ownerId: userId,
      ownerType: CreditHolderType.User,
      amount: 5,
      consumedAssigned: 0,
      expiresAt: new Date('2030-01-01'),
      source: 'promo',
      fundingSource: 'granted',
    },
    {
      ownerId: userId,
      ownerType: CreditHolderType.User,
      amount: 20,
      consumedAssigned: 0,
      expiresAt: new Date('2010-01-01'),
      source: 'pack',
      fundingSource: 'purchased',
      settledAt: new Date(),
    },
    {
      ownerId: userId,
      ownerType: CreditHolderType.User,
      amount: 5,
      consumedAssigned: 0,
      expiresAt: new Date('2020-01-01'),
      source: 'pack',
      fundingSource: 'purchased',
    },
  ]);
  const native = await loadCreditHolderFundingSnapshot(userId, CreditHolderType.User, boundedRead());
  const baseline = await loadCreditHolderFundingSnapshot(userId, CreditHolderType.User);
  expect(native.lots.map(lot => lot.expiresAt)).toEqual(baseline.lots.map(lot => lot.expiresAt));
  expect(native.lots).toHaveLength(3);
  expect(native.currentCredits).toBe(4);
  const existing = await usageEventRepository.record(event(4));
  expect(await record(event(4))).toEqual({ status: 'recorded' });
  const rows = await UsageEvent.find({ userId }).lean();
  expect(rows[1].fundingBreakdown).toEqual(existing!.fundingBreakdown);
  expect(rows[1].fundingBreakdown).toEqual({ granted: 1, purchased: 3, subscription: 0, unknown: 0 });
});

it('does not read a holder balance when bounded funding has no lots', async () => {
  const findOne = vi.spyOn(mongoose.mongo.Collection.prototype, 'findOne');
  expect(await loadCreditHolderFundingSnapshot(userId, CreditHolderType.User, boundedRead())).toEqual({
    lots: [],
    currentCredits: 0,
  });
  expect(findOne).not.toHaveBeenCalled();
});

it('throws for a missing holder in either funding mode and leaves a live actor receipt unstamped on lookup failure', async () => {
  await CreditLot.collection.insertOne({
    ownerId: userId,
    ownerType: CreditHolderType.User,
    amount: 5,
    expiresAt: new Date('2030-01-01'),
    source: 'promo',
    consumedAssigned: 0,
  });
  vi.spyOn(mongoose.mongo.Collection.prototype, 'findOne').mockResolvedValue(null);
  await expect(loadCreditHolderFundingSnapshot(userId, CreditHolderType.User)).rejects.toThrow('not found');
  await expect(loadCreditHolderFundingSnapshot(userId, CreditHolderType.User, boundedRead())).rejects.toThrow(
    'not found'
  );
  expect(await record()).toEqual({ status: 'recorded' });
  vi.restoreAllMocks();
  expect((await UsageEvent.findOne().lean())!).not.toHaveProperty('fundingBreakdown');
});

it('serializes concurrent actor erasure after a receipt without resurrecting usage', async () => {
  const original = mongoose.mongo.Collection.prototype.insertOne;
  let reached!: () => void;
  let release!: () => void;
  const atInsert = new Promise<void>(resolve => {
    reached = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  vi.spyOn(mongoose.mongo.Collection.prototype, 'insertOne').mockImplementation(async function (
    ...args: Parameters<typeof original>
  ) {
    if (this.collectionName === UsageEvent.collection.name) {
      reached();
      await gate;
    }
    return original.apply(this, args);
  });
  const receipt = record(event(0));
  await atInsert;
  const erasure = (async () => {
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $set: { 'deletion.purgeStartedAt': new Date() } }
    );
    await UsageEvent.collection.deleteMany({ userId });
  })();
  release();
  expect(await receipt).toEqual({ status: 'recorded' });
  await erasure;
  expect(await UsageEvent.countDocuments()).toBe(0);
  expect(await record(event(0))).toEqual({ status: 'skipped', reason: 'owner_unavailable' });
});

it('aborts a real organization write conflict when erasure wins after actor fencing', async () => {
  const ownerId = new mongoose.Types.ObjectId().toHexString();
  await Organization.collection.insertOne({ _id: new mongoose.Types.ObjectId(ownerId), currentCredits: 4 });
  const original = mongoose.mongo.Collection.prototype.updateOne;
  let reached!: () => void;
  let release!: () => void;
  const atOrganization = new Promise<void>(resolve => {
    reached = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  vi.spyOn(mongoose.mongo.Collection.prototype, 'updateOne').mockImplementation(async function (
    ...args: Parameters<typeof original>
  ) {
    if (this.collectionName === Organization.collection.name && args[2]?.session) {
      reached();
      await gate;
    }
    return original.apply(this, args);
  });
  const receipt = record({ ...event(0), ownerId, ownerType: CreditHolderType.Organization });
  await atOrganization;
  await Organization.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(ownerId) },
    { $set: { deletedAt: new Date() } }
  );
  await UsageEvent.collection.deleteMany({ ownerId });
  release();
  expect(await receipt).toEqual({ status: 'unknown', reason: 'persistence_failed' });
  expect(await UsageEvent.countDocuments()).toBe(0);
  expect((await User.collection.findOne({ _id: new mongoose.Types.ObjectId(userId) }))!.__v).toBeUndefined();
});
