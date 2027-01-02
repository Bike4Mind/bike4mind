import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { AdminSettings, CreditTransaction, Organization, UsageEvent, User } from '@bike4mind/database';
import { CreditHolderType } from '@bike4mind/common';
import {
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { recordMementoFailureUsage, type MementoFailureUsage } from './mementoFailureUsage';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: MongoMemoryReplSet;
const usage: MementoFailureUsage = {
  provider: 'openai',
  model: 'test-model',
  status: 'error',
  costUsd: 0.02,
  providerInputTokens: 100,
  providerOutputTokens: 3,
};
const record = (userId: string, value = usage) =>
  recordMementoFailureUsage({ userId, usage: value, remainingTimeInMillis: () => 10_000 });
const nativeCollection = mongoose.mongo.Collection.prototype;

beforeAll(async () => {
  database = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
    instanceOpts: [{ args: ['--setParameter', 'enableTestCommands=1'] }],
  });
  await mongoose.connect(database.getUri(), { autoIndex: false, monitorCommands: true });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Organization.deleteMany({}),
    UsageEvent.deleteMany({}),
    CreditTransaction.deleteMany({}),
    AdminSettings.deleteMany({}),
  ]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await mongoose.connection.db!.admin().command({ configureFailPoint: 'failCommand', mode: 'off' });
  await mongoose.connection.db!.admin().command({ killAllSessions: [] });
});
async function seed(organization = false) {
  const id = new mongoose.Types.ObjectId();
  const orgId = new mongoose.Types.ObjectId();
  if (organization)
    await Organization.collection.insertOne({
      _id: orgId,
      name: 'Test organization',
      currentCredits: 0,
      userId: id.toHexString(),
    });
  await User.collection.insertOne({
    _id: id,
    username: `recorder-${id}`,
    currentCredits: 0,
    ...(organization ? { organizationId: orgId.toHexString() } : {}),
  });
  return { id: id.toHexString(), orgId };
}
async function blockCommand(command: string) {
  await mongoose.connection.db!.admin().command({
    configureFailPoint: 'failCommand',
    mode: { times: 2 },
    data: { failCommands: [command], blockConnection: true, blockTimeMS: 2_000 },
  });
}

describe('memento failure receipts on native Mongo transactions', () => {
  it.each(
    [false, true].flatMap(organization =>
      [false, true].flatMap(enforceCredits =>
        [false, true].map(billOperationalUsage => ({ organization, enforceCredits, billOperationalUsage }))
      )
    )
  )('records provider costs at zero balance for %j', async ({ organization, enforceCredits, billOperationalUsage }) => {
    await AdminSettings.collection.insertMany([
      { settingName: 'enforceCredits', settingValue: enforceCredits },
      { settingName: 'billOperationalUsage', settingValue: billOperationalUsage },
    ]);
    const { id, orgId } = await seed(organization);
    expect(await record(id)).toEqual({ status: 'recorded' });
    const event = await UsageEvent.findOne({ userId: id }).lean();
    expect(event).toMatchObject({
      ownerId: organization ? orgId.toHexString() : id,
      ownerType: organization ? CreditHolderType.Organization : CreditHolderType.User,
      creditsCharged: 0,
      costUsd: 0.02,
      providerInputTokens: 100,
      requestMeta: { operation: 'memento' },
    });
    expect((await User.findById(id).lean())?.currentCredits).toBe(0);
    if (organization) expect((await Organization.findById(orgId).lean())?.currentCredits).toBe(0);
    expect(await CreditTransaction.countDocuments()).toBe(0);
  });

  it.each([
    { costUsd: Number.NaN },
    { providerInputTokens: -1 },
    { creditsCharged: 1 },
    { rawResponse: 'private provider payload' },
    { fundingSource: 'paid' },
  ])('rejects invalid or unapproved data without touching Mongo: %j', async invalid => {
    const { id } = await seed();
    const guard = vi.spyOn(nativeCollection, 'findOneAndUpdate');
    expect(await record(id, { ...usage, ...invalid } as MementoFailureUsage)).toEqual({
      status: 'skipped',
      reason: 'invalid_usage',
    });
    expect(guard).not.toHaveBeenCalled();
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect((await User.findById(id).lean())?.__v).toBeUndefined();
  });

  it.each(['deletedAt', 'deletion.purgeStartedAt', 'accountFilePurge.startedAt'])(
    'does not resurrect usage after %s',
    async field => {
      const { id } = await seed();
      await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { [field]: new Date() } });
      expect(await record(id)).toEqual({ status: 'skipped', reason: 'owner_unavailable' });
      expect(await UsageEvent.countDocuments()).toBe(0);
    }
  );

  it('records the usage of a former member as their own', async () => {
    const { id, orgId } = await seed(true);
    await Organization.collection.updateOne(
      { _id: orgId },
      { $set: { userId: new mongoose.Types.ObjectId().toHexString() } }
    );
    expect(await record(id)).toEqual({ status: 'recorded' });
    expect(await UsageEvent.findOne().lean()).toMatchObject({ ownerId: id, ownerType: CreditHolderType.User });
  });

  it('rejects a deleted organization rather than attributing its member personally', async () => {
    const { id, orgId } = await seed(true);
    await Organization.collection.updateOne({ _id: orgId }, { $set: { deletedAt: new Date() } });
    expect(await record(id)).toEqual({ status: 'skipped', reason: 'owner_unavailable' });
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect((await User.findById(id).lean())?.__v).toBeUndefined();
  });

  it.each(['deletion.purgeStartedAt', 'accountFilePurge.startedAt', 'organization'] as const)(
    'serializes %s erasure with the recorder guard',
    async holder => {
      const { id, orgId } = await seed(holder === 'organization');
      let release!: () => void;
      let entered!: () => void;
      const paused = new Promise<void>(resolve => {
        entered = resolve;
      });
      const resume = new Promise<void>(resolve => {
        release = resolve;
      });
      const original = nativeCollection.insertOne;
      vi.spyOn(nativeCollection, 'insertOne').mockImplementation(async function (...args) {
        if (this.collectionName === UsageEvent.collection.name) {
          entered();
          await resume;
        }
        return original.apply(this, args);
      });
      const pendingRecord = record(id);
      await Promise.race([
        paused,
        pendingRecord.then(result => {
          throw new Error(`recorder stopped before insert: ${JSON.stringify(result)}`);
        }),
      ]);
      let erased = false;
      const erasure = (async () => {
        const organization = holder === 'organization';
        const collection = organization ? Organization.collection : User.collection;
        await collection.updateOne(
          { _id: organization ? orgId : new mongoose.Types.ObjectId(id) },
          { $set: { [organization ? 'deletedAt' : holder]: new Date() } }
        );
        await UsageEvent.collection.deleteMany({ userId: id });
        erased = true;
      })();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(erased).toBe(false);
      release();
      expect(await pendingRecord).toEqual({ status: 'recorded' });
      await erasure;
      expect(await UsageEvent.countDocuments()).toBe(0);
      expect(await record(id)).toEqual({ status: 'skipped', reason: 'owner_unavailable' });
    }
  );

  it('sends a server time limit with every receipt write and the commit', async () => {
    const { id } = await seed(true);
    const sent: { commandName: string; maxTimeMS?: number }[] = [];
    const client = mongoose.connection.getClient();
    const listener = (event: { commandName: string; command: { maxTimeMS?: number } }) =>
      sent.push({ commandName: event.commandName, maxTimeMS: event.command.maxTimeMS });
    client.on('commandStarted', listener);
    try {
      expect(await record(id)).toEqual({ status: 'recorded' });
    } finally {
      client.off('commandStarted', listener);
    }
    expect(sent).toEqual([
      { commandName: 'findAndModify', maxTimeMS: 500 },
      { commandName: 'update', maxTimeMS: 500 },
      { commandName: 'insert', maxTimeMS: 500 },
      { commandName: 'commitTransaction', maxTimeMS: 500 },
    ]);
  });

  it('does not replay an insert when a committed transaction loses its acknowledgement', async () => {
    const { id } = await seed();
    const client = mongoose.connection.getClient();
    const start = client.startSession.bind(client);
    let commits = 0;
    vi.spyOn(client, 'startSession').mockImplementation((...args) => {
      const session = start(...args);
      const commit = session.commitTransaction.bind(session);
      vi.spyOn(session, 'commitTransaction').mockImplementation(async (...options) => {
        commits++;
        await commit(...options);
        const error = new mongoose.mongo.MongoServerError({ message: 'acknowledgement lost', code: 91 });
        error.addErrorLabel('UnknownTransactionCommitResult');
        error.addErrorLabel('TransientTransactionError');
        throw error;
      });
      return session;
    });
    const insert = vi.spyOn(nativeCollection, 'insertOne');
    expect(await record(id)).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(commits).toBe(1);
    expect(
      insert.mock.calls.filter(
        (_args, index) => insert.mock.contexts[index].collectionName === UsageEvent.collection.name
      )
    ).toHaveLength(1);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('does not replay a transiently labeled native insert failure', async () => {
    const { id } = await seed();
    const original = nativeCollection.insertOne;
    let attempts = 0;
    vi.spyOn(nativeCollection, 'insertOne').mockImplementation(async function (...args) {
      if (this.collectionName === UsageEvent.collection.name) {
        attempts++;
        const error = new mongoose.mongo.MongoServerError({ message: 'write conflict', code: 112 });
        error.addErrorLabel('TransientTransactionError');
        throw error;
      }
      return original.apply(this, args);
    });
    expect(await record(id)).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(attempts).toBe(1);
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect((await User.findById(id).lean())?.__v).toBeUndefined();
  });

  it('reports cleanup failure without replaying a committed receipt', async () => {
    const { id } = await seed();
    const client = mongoose.connection.getClient();
    const start = client.startSession.bind(client);
    vi.spyOn(client, 'startSession').mockImplementation((...args) => {
      const session = start(...args);
      const end = session.endSession.bind(session);
      vi.spyOn(session, 'endSession').mockImplementation(async options => {
        expect(options).toBeUndefined();
        await end(options);
        throw new Error('cleanup failed');
      });
      return session;
    });
    expect(await record(id)).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    vi.restoreAllMocks();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('bounds native server selection when no server is eligible', async () => {
    const { id } = await seed();
    const topology = mongoose.connection.getClient().topology!;
    const select = topology.selectServer.bind(topology);
    vi.spyOn(topology, 'selectServer').mockImplementation((_selector, options) => select(() => [], options));
    const started = performance.now();
    expect(await record(id)).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(performance.now() - started).toBeLessThan(1_800);
    vi.restoreAllMocks();
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it.each(['findAndModify', 'insert', 'commitTransaction'])(
    'bounds a native %s stall without retrying the receipt',
    async command => {
      const { id } = await seed();
      await blockCommand(command);
      const insert = vi.spyOn(nativeCollection, 'insertOne');
      const started = performance.now();
      expect(await record(id)).toEqual({ status: 'unknown', reason: 'persistence_failed' });
      expect(performance.now() - started).toBeLessThan(1_800);
      expect(
        insert.mock.calls.filter(
          (_args, index) => insert.mock.contexts[index].collectionName === UsageEvent.collection.name
        ).length
      ).toBeLessThanOrEqual(1);
    }
  );

  it('bounds stalled session cleanup and still ends the session afterwards', async () => {
    const { id } = await seed();
    const client = mongoose.connection.getClient();
    const start = client.startSession.bind(client);
    let session!: mongoose.mongo.ClientSession;
    vi.spyOn(client, 'startSession').mockImplementation((...args) => {
      session = start(...args);
      const end = session.endSession.bind(session);
      vi.spyOn(session, 'endSession').mockImplementation(async options => {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        await end(options);
      });
      return session;
    });
    const started = performance.now();
    expect(await record(id)).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(performance.now() - started).toBeLessThan(1_800);
    expect(session.hasEnded).toBe(false);
    await vi.waitFor(() => expect(session.hasEnded).toBe(true), { timeout: 5_000 });
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('bounds a native abort stall after an insert failure', async () => {
    const { id } = await seed();
    await blockCommand('abortTransaction');
    const original = nativeCollection.insertOne;
    vi.spyOn(nativeCollection, 'insertOne').mockImplementation(async function (...args) {
      if (this.collectionName === UsageEvent.collection.name) throw new Error('insert rejected');
      return original.apply(this, args);
    });
    const started = performance.now();
    expect(await record(id)).toEqual({ status: 'unknown', reason: 'persistence_failed' });
    expect(performance.now() - started).toBeLessThan(1_800);
  });
});
