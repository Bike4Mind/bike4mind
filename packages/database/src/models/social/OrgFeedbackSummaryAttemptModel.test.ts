import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditHolderType, type OrgFeedbackSummaryArtifact } from '@bike4mind/common';
import { createMongoReplSet, settleAutoIndexBuilds } from '../../__test__/createMongoServer';
import { User } from '../auth/UserModel';
import { Organization } from '../infra/admin/OrganizationModel';
import { UsageEvent } from '../billing/UsageEventModel';
import { OrgFeedbackSummaryJob } from './OrgFeedbackSummaryJobModel';
import {
  OrgFeedbackSummaryAttempt,
  OrgFeedbackSummaryAttemptStore,
  OrgFeedbackSummaryRecoveryError,
  OrgFeedbackSummaryResult,
  OrgFeedbackSummarySubjectFence,
  ORG_FEEDBACK_SUMMARY_STALE_DISPATCH_MS,
  type OrgFeedbackSummaryUsageFact,
} from './OrgFeedbackSummaryAttemptModel';

const userId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const organizationId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const summaryJobId = 'summary-recovery-test';
const input = { summaryJobId, requestedBy: userId, organizationId };
const model = { backend: 'bedrock', id: 'test-model' };
const usage: OrgFeedbackSummaryUsageFact = {
  feature: 'operations',
  provider: model.backend,
  model: model.id,
  inputTokens: 10,
  outputTokens: 3,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0.01,
  creditsCharged: 0,
  status: 'ok',
  source: 'system',
};
const artifact: OrgFeedbackSummaryArtifact = {
  organizationId,
  summaryJobId,
  range: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-31T23:59:59.999Z' },
  model: model.id,
  counts: { totals: { count: 1 }, byDay: [], bySubject: [], byType: [], byStatus: [], byTag: [] },
  generatedAt: '2026-09-01T00:00:00.000Z',
  summary: 'Aggregate feedback summary',
};

const store = () => new OrgFeedbackSummaryAttemptStore();
const users = () => mongoose.connection.db!.collection(User.collection.name);
const organizations = () => mongoose.connection.db!.collection(Organization.collection.name);
const events = () => mongoose.connection.db!.collection(UsageEvent.collection.name);

async function stage() {
  const attempt = await store().register(input);
  const token = await store().claimDispatch(attempt, model);
  expect(token).toBeTypeOf('string');
  await store().stageOutcome(attempt, token!, { usage, artifact });
  return attempt;
}

function loseNextCommitAcknowledgement() {
  const startSession = mongoose.connection.startSession.bind(mongoose.connection);
  vi.spyOn(mongoose.connection, 'startSession').mockImplementationOnce(async (...args) => {
    const session = await startSession(...args);
    const withTransaction = session.withTransaction.bind(session);
    vi.spyOn(session, 'withTransaction').mockImplementationOnce(async (...transactionArgs) => {
      await withTransaction(...transactionArgs);
      throw new Error('simulated lost commit acknowledgement');
    });
    return session;
  });
}

function interceptUsageCollection() {
  const db = mongoose.connection.db!;
  const collection = db.collection.bind(db);
  const usageCollection = collection(UsageEvent.collection.name);
  vi.spyOn(db, 'collection').mockImplementation((...args) =>
    args[0] === UsageEvent.collection.name ? usageCollection : collection(...args)
  );
  return usageCollection;
}

describe('organization feedback attempt recovery with real transactions', () => {
  let replSet: MongoMemoryReplSet;

  beforeAll(async () => {
    replSet = await createMongoReplSet();
    await mongoose.connect(replSet.getUri(), { autoIndex: false, monitorCommands: true });
    await settleAutoIndexBuilds(mongoose);
    await OrgFeedbackSummaryResult.createIndexes();
  });

  beforeEach(async () => {
    await Promise.all([
      users().deleteMany({}),
      organizations().deleteMany({}),
      events().deleteMany({}),
      OrgFeedbackSummaryAttempt.deleteMany({}),
      OrgFeedbackSummaryJob.deleteMany({}),
      OrgFeedbackSummaryResult.deleteMany({}),
      OrgFeedbackSummarySubjectFence.deleteMany({}),
    ]);
    await mongoose.connection.db!.collection(OrgFeedbackSummaryJob.collection.name).insertOne({
      summaryJobId,
      requestedBy: userId,
      organizationId,
      status: 'pending',
    });
    await users().insertOne({ _id: new mongoose.Types.ObjectId(userId) });
    await organizations().insertOne({ _id: new mongoose.Types.ObjectId(organizationId) });
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await mongoose.disconnect();
    await replSet?.stop();
  });

  it('elects one dispatch winner across independently registered concurrent deliveries', async () => {
    const attempts = await Promise.all(Array.from({ length: 6 }, () => store().register(input)));
    expect(new Set(attempts.map(attempt => attempt.requestId)).size).toBe(1);
    expect(new Set(attempts.map(attempt => attempt.usageEventId)).size).toBe(1);
    const tokens = await Promise.all(attempts.map(attempt => store().claimDispatch(attempt, model)));
    expect(tokens.filter(Boolean)).toHaveLength(1);
    expect(await store().get(summaryJobId)).toMatchObject({ state: 'dispatched', dispatchToken: tokens.find(Boolean) });
    await expect(store().flushUsage(summaryJobId)).rejects.toThrow('inference will not be repeated');
    expect(await events().countDocuments()).toBe(0);
  });

  it('reconciles a committed dispatch whose acknowledgement was lost', async () => {
    const attempt = await store().register(input);
    loseNextCommitAcknowledgement();
    const token = await store().claimDispatch(attempt, model);
    expect(token).toBeTypeOf('string');
    expect(await store().get(summaryJobId)).toMatchObject({ state: 'dispatched', dispatchToken: token });
    expect(await store().claimDispatch(attempt, model)).toBeNull();
  });

  it('recovers a staged outcome after the transaction commits but acknowledgement is lost', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    loseNextCommitAcknowledgement();
    await expect(store().stageOutcome(attempt, token!, { usage, artifact })).rejects.toThrow(
      'simulated lost commit acknowledgement'
    );
    expect(await store().get(summaryJobId)).toMatchObject({ state: 'outcome_known', outcome: { usage, artifact } });
    await store().flushUsage(summaryJobId);
    expect(await events().countDocuments()).toBe(1);
    expect(await store().claimDispatch(attempt, model)).toBeNull();
  });

  it.each(['missing user', 'missing organization'])('refuses registration with a %s', async condition => {
    if (condition === 'missing user') await users().deleteMany({});
    else await organizations().deleteMany({});
    await expect(store().register(input)).rejects.toBeInstanceOf(OrgFeedbackSummaryRecoveryError);
    expect(await OrgFeedbackSummaryAttempt.countDocuments()).toBe(0);
    expect(await OrgFeedbackSummarySubjectFence.countDocuments()).toBe(0);
  });

  it('keeps rejected native usage inserts pending and retries the same event identity', async () => {
    const attempt = await stage();
    const collection = interceptUsageCollection();
    vi.spyOn(collection, 'insertOne').mockRejectedValueOnce(new Error('simulated insert rejection'));
    await expect(store().flushUsage(summaryJobId)).rejects.toThrow('simulated insert rejection');
    expect(await events().countDocuments()).toBe(0);
    expect(await store().get(summaryJobId)).toMatchObject({ accounting: 'pending' });
    await store().flushUsage(summaryJobId);
    await store().flushUsage(summaryJobId);
    const rows = await events().find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      _id: new mongoose.Types.ObjectId(attempt.usageEventId),
      requestId: attempt.requestId,
      userId,
      ownerId: organizationId,
      ownerType: CreditHolderType.Organization,
      costUsd: usage.costUsd,
      creditsCharged: 0,
    });
  });

  it('recovers a committed usage transaction after lost acknowledgement without inserting twice', async () => {
    const attempt = await stage();
    loseNextCommitAcknowledgement();
    await expect(store().flushUsage(summaryJobId)).rejects.toThrow('simulated lost commit acknowledgement');
    expect(await events().countDocuments()).toBe(1);
    expect(await store().flushUsage(summaryJobId)).toMatchObject({ accounting: 'recorded' });
    expect(await events().countDocuments()).toBe(1);
    expect(await events().findOne({ _id: new mongoose.Types.ObjectId(attempt.usageEventId) })).toMatchObject({
      requestId: attempt.requestId,
    });
  });

  it('rejects a conflicting existing stable event identity without acknowledging accounting', async () => {
    const attempt = await stage();
    await events().insertOne({
      _id: new mongoose.Types.ObjectId(attempt.usageEventId),
      requestId: 'other-request',
      costUsd: usage.costUsd,
    });
    await expect(store().flushUsage(summaryJobId)).rejects.toThrow('identity conflict');
    expect(await store().get(summaryJobId)).toMatchObject({ accounting: 'pending' });
    expect(await events().countDocuments()).toBe(1);
  });

  it('recovers persisted outcomes and results through a new store before accounting completes', async () => {
    const attempt = await stage();
    expect(await store().get(summaryJobId)).toMatchObject({ outcome: { usage, artifact }, accounting: 'pending' });
    const durable = await OrgFeedbackSummaryAttempt.findById(attempt._id).lean();
    expect(durable?.outcome).toEqual({ usage, failed: false });
    expect(durable?.outcome).not.toHaveProperty('artifact');
    expect(await store().claimDispatch(attempt, model)).toBeNull();
    await store().flushUsage(summaryJobId);
    await store().markArtifactStored(summaryJobId);
    expect(await store().get(summaryJobId)).toMatchObject({ accounting: 'recorded', artifactStored: true });
  });

  it.each(['missing user', 'deleted user', 'user purge', 'file purge', 'missing organization', 'deleted organization'])(
    'rejects %s before dispatch and leaves the attempt unclaimed',
    async condition => {
      const attempt = await store().register(input);
      if (condition === 'missing user') await users().deleteMany({});
      if (condition === 'deleted user') await users().updateOne({}, { $set: { deletedAt: new Date() } });
      if (condition === 'user purge') await users().updateOne({}, { $set: { 'deletion.purgeStartedAt': new Date() } });
      if (condition === 'file purge')
        await users().updateOne({}, { $set: { 'accountFilePurge.startedAt': new Date() } });
      if (condition === 'missing organization') await organizations().deleteMany({});
      if (condition === 'deleted organization')
        await organizations().updateOne({}, { $set: { deletedAt: new Date() } });
      await expect(store().claimDispatch(attempt, model)).rejects.toBeInstanceOf(OrgFeedbackSummaryRecoveryError);
      expect(await store().get(summaryJobId)).toMatchObject({ state: 'registered', accounting: 'pending' });
      expect(await events().countDocuments()).toBe(0);
    }
  );

  it.each(['deleted personal organization', 'surviving organization'])(
    'does not resurrect erased pending usage or results with a %s',
    async condition => {
      const attempt = await stage();
      await store().eraseSubject(userId);
      await users().deleteMany({});
      if (condition === 'deleted personal organization') await organizations().deleteMany({});
      await expect(store().flushUsage(summaryJobId)).rejects.toBeInstanceOf(OrgFeedbackSummaryRecoveryError);
      await expect(store().stageOutcome(attempt, 'stale-token', { usage, artifact })).rejects.toBeInstanceOf(
        OrgFeedbackSummaryRecoveryError
      );
      await expect(store().register(input)).rejects.toBeInstanceOf(OrgFeedbackSummaryRecoveryError);
      expect(await events().countDocuments()).toBe(0);
      expect(await OrgFeedbackSummaryResult.countDocuments()).toBe(0);
      const tombstone = await OrgFeedbackSummaryAttempt.findById(attempt._id).lean();
      expect(tombstone).toMatchObject({ state: 'erased', accounting: 'unresolved' });
      for (const key of [
        'requestedBy',
        'organizationId',
        'summaryJobId',
        'requestId',
        'outcome',
        'dispatchToken',
        'usageEventId',
      ])
        expect(tombstone).not.toHaveProperty(key);
      expect(await OrgFeedbackSummarySubjectFence.findOne().lean()).toMatchObject({ erased: true });
    }
  );

  it('retries a conflicting owner guard and refuses usage after a concurrent purge marker', async () => {
    await stage();
    const db = mongoose.connection.db!;
    const collection = db.collection.bind(db);
    const userCollection = collection(User.collection.name);
    const updateOne = userCollection.updateOne.bind(userCollection);
    let reachedGuard!: () => void;
    let releaseGuard!: () => void;
    const reached = new Promise<void>(resolve => {
      reachedGuard = resolve;
    });
    const release = new Promise<void>(resolve => {
      releaseGuard = resolve;
    });
    vi.spyOn(db, 'collection').mockImplementation((...args) =>
      args[0] === User.collection.name ? userCollection : collection(...args)
    );
    vi.spyOn(userCollection, 'updateOne').mockImplementationOnce(async (...args) => {
      reachedGuard();
      await release;
      return updateOne(...args);
    });
    const failedFlush = expect(store().flushUsage(summaryJobId)).rejects.toBeInstanceOf(
      OrgFeedbackSummaryRecoveryError
    );
    await reached;
    try {
      await updateOne(
        { _id: new mongoose.Types.ObjectId(userId) },
        { $set: { 'deletion.purgeStartedAt': new Date() } }
      );
    } finally {
      releaseGuard();
    }
    await failedFlush;
    expect(await events().countDocuments()).toBe(0);
    expect(await store().get(summaryJobId)).toMatchObject({ accounting: 'pending' });
    await store().eraseSubject(userId);
    expect(await OrgFeedbackSummaryResult.countDocuments()).toBe(0);
    expect(await store().get(summaryJobId)).toMatchObject({ state: 'erased' });
  });

  it('keeps the erased subject fence after attempt deletion and blocks a new job', async () => {
    await stage();
    await store().eraseSubject(userId);
    await OrgFeedbackSummaryAttempt.deleteMany({});
    await expect(store().register({ ...input, summaryJobId: 'new-job' })).rejects.toBeInstanceOf(
      OrgFeedbackSummaryRecoveryError
    );
    expect(await OrgFeedbackSummaryAttempt.countDocuments()).toBe(0);
    expect(await OrgFeedbackSummaryResult.countDocuments()).toBe(0);
  });

  it('sends a server time limit with every store command and commit', async () => {
    const sent: { commandName: string; maxTimeMS?: number }[] = [];
    const client = mongoose.connection.getClient();
    const listener = (event: { commandName: string; command: { maxTimeMS?: number } }) =>
      sent.push({ commandName: event.commandName, maxTimeMS: event.command.maxTimeMS });
    client.on('commandStarted', listener);
    try {
      await stage();
      await store().flushUsage(summaryJobId);
      await store().markArtifactStored(summaryJobId);
      await store().retire(summaryJobId);
      await store().eraseSubject(userId);
    } finally {
      client.off('commandStarted', listener);
    }
    expect(new Set(sent.map(command => command.commandName))).toEqual(
      new Set(['create', 'find', 'update', 'insert', 'delete', 'commitTransaction'])
    );
    expect(sent.filter(command => command.maxTimeMS !== 20_000)).toEqual([]);
  });

  it('retires into an anonymous terminal tombstone and removes retained results', async () => {
    const attempt = await stage();
    await expect(store().retire(summaryJobId)).rejects.toBeInstanceOf(OrgFeedbackSummaryRecoveryError);
    await store().flushUsage(summaryJobId);
    await store().markArtifactStored(summaryJobId);
    await store().retire(summaryJobId);
    await store().retire(summaryJobId);
    const terminal = await store().get(summaryJobId);
    expect(terminal).toMatchObject({ _id: attempt._id, state: 'completed', accounting: 'recorded' });
    for (const key of [
      'requestedBy',
      'organizationId',
      'summaryJobId',
      'requestId',
      'outcome',
      'dispatchToken',
      'usageEventId',
    ])
      expect(terminal).not.toHaveProperty(key);
    expect(await OrgFeedbackSummaryResult.countDocuments()).toBe(0);
    await expect(store().register(input)).rejects.toBeInstanceOf(OrgFeedbackSummaryRecoveryError);
    expect(await events().countDocuments()).toBe(1);
  });

  it('fails the job of an abandoned dispatch without resolving the attempt', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    expect(await store().markFailed(input, 'stale delivery')).toBe(false);
    await OrgFeedbackSummaryAttempt.collection.updateOne(
      { _id: attempt._id },
      { $set: { dispatchedAt: new Date(Date.now() - ORG_FEEDBACK_SUMMARY_STALE_DISPATCH_MS - 1000) } }
    );
    expect(await store().markFailed(input, 'abandoned dispatch')).toBe(true);
    expect(await OrgFeedbackSummaryJob.findOne({ summaryJobId }).lean()).toMatchObject({
      status: 'failed',
      activeKey: summaryJobId,
    });
    expect(await store().get(summaryJobId)).toMatchObject({ state: 'dispatched', dispatchToken: token });
    expect(await events().countDocuments()).toBe(0);
  });

  it('erases results keyed by the attempt id even when the attempt id was stored as an ObjectId', async () => {
    const attemptId = new mongoose.Types.ObjectId();
    await mongoose.connection.db!.collection(OrgFeedbackSummaryAttempt.collection.name).insertOne({
      _id: attemptId as unknown as string,
      requestedBy: userId,
      state: 'outcome_known',
      accounting: 'recorded',
      artifactStored: false,
      revision: 0,
      createdAt: new Date(),
    });
    await OrgFeedbackSummaryResult.collection.insertOne({
      _id: String(attemptId),
      outcome: {},
      expiresAt: new Date(Date.now() + 60_000),
    });
    await store().eraseSubject(userId);
    expect(await OrgFeedbackSummaryResult.countDocuments()).toBe(0);
  });

  it('bounds retained results to fourteen days and does not expose expired provider failures', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    await store().stageOutcome(attempt, token!, {
      usage,
      failure: { name: 'ProviderError', message: 'private provider detail' },
    });
    const result = await OrgFeedbackSummaryResult.findById(attempt._id).lean();
    expect(result?.expiresAt.getTime()).toBe(attempt.createdAt.getTime() + 14 * 24 * 60 * 60 * 1000);
    const indexes = await OrgFeedbackSummaryResult.collection.indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 })])
    );
    await OrgFeedbackSummaryResult.updateOne({ _id: attempt._id }, { $set: { expiresAt: new Date(0) } });
    const recovered = await store().get(summaryJobId);
    expect(recovered?.outcome?.usage).toEqual(usage);
    expect(recovered?.outcome?.failure?.message).not.toContain('private provider detail');
    expect(recovered?.outcome?.failure?.message).toContain('expired');
  });
});
