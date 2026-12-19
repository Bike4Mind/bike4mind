import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditHolderType } from '@bike4mind/common';
import { createMongoReplSet, settleAutoIndexBuilds } from '../../../__test__/createMongoServer';
import { User } from '../../auth/UserModel';
import { UsageEvent } from '../../billing/UsageEventModel';
import { Organization } from '../admin/OrganizationModel';
import { IngestedEmailModel } from './IngestedEmailModel';
import {
  EmailAnalysisAttempt,
  EmailAnalysisAttemptStore,
  EmailAnalysisRecoveryError,
  EmailAnalysisResult,
  EmailAnalysisSubjectFence,
  type EmailAnalysisUsageFact,
} from './EmailAnalysisAttemptModel';

const userId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const organizationId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const emailId = 'cccccccccccccccccccccccc';
const input = { emailId, userId, organizationId, stage: 'analysis' as const };
const model = { backend: 'bedrock', id: 'test-model' };
const usage: EmailAnalysisUsageFact = {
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
const result = { reply: 'Recovered email result', info: { inputTokens: 10, outputTokens: 3 } };
const store = () => new EmailAnalysisAttemptStore();
const collection = (name: string) => mongoose.connection.db!.collection(name);

async function stage() {
  const attempt = await store().register(input);
  const token = await store().claimDispatch(attempt, model);
  expect(token).toBeTypeOf('string');
  await store().stageOutcome(attempt, token!, { usage, result });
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

describe('email analysis attempt recovery with real transactions', () => {
  let replSet: MongoMemoryReplSet;

  beforeAll(async () => {
    replSet = await createMongoReplSet();
    await mongoose.connect(replSet.getUri(), { autoIndex: false });
    await settleAutoIndexBuilds(mongoose);
    await EmailAnalysisResult.createIndexes();
    await UsageEvent.createCollection();
  });

  beforeEach(async () => {
    for (const name of [
      User.collection.name,
      Organization.collection.name,
      IngestedEmailModel.collection.name,
      UsageEvent.collection.name,
      EmailAnalysisAttempt.collection.name,
      EmailAnalysisResult.collection.name,
      EmailAnalysisSubjectFence.collection.name,
    ])
      await collection(name).deleteMany({});
    await collection(User.collection.name).insertOne({ _id: new mongoose.Types.ObjectId(userId) });
    await collection(Organization.collection.name).insertOne({ _id: new mongoose.Types.ObjectId(organizationId) });
    await collection(IngestedEmailModel.collection.name).insertOne({
      _id: new mongoose.Types.ObjectId(emailId),
      userId,
    });
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await mongoose.disconnect();
    await replSet?.stop();
  });

  it('creates recovery collections outside a transaction before registering', async () => {
    const create = vi.spyOn(mongoose.connection.db!, 'createCollection');
    await store().register(input);
    const names = [EmailAnalysisAttempt, EmailAnalysisResult, EmailAnalysisSubjectFence].map(
      model => model.collection.name
    );
    expect(create.mock.calls.map(call => call[0])).toEqual(names);
    for (const [, options] of create.mock.calls) expect(options).not.toHaveProperty('session');
  });

  it('repairs a missing result TTL index outside a transaction before dispatch', async () => {
    await EmailAnalysisResult.collection.dropIndex('expiresAt_1');
    const db = mongoose.connection.db!;
    const getCollection = db.collection.bind(db);
    const results = getCollection(EmailAnalysisResult.collection.name);
    vi.spyOn(db, 'collection').mockImplementation((...args) =>
      args[0] === EmailAnalysisResult.collection.name ? results : getCollection(...args)
    );
    const createIndex = vi.spyOn(results, 'createIndex');
    const attempt = await store().register(input);
    expect(createIndex).toHaveBeenCalledWith({ expiresAt: 1 }, expect.objectContaining({ expireAfterSeconds: 0 }));
    for (const [, options] of createIndex.mock.calls) expect(options).not.toHaveProperty('session');
    expect(
      (await EmailAnalysisResult.collection.indexes()).some(
        index => index.key.expiresAt === 1 && index.expireAfterSeconds === 0
      )
    ).toBe(true);
    expect(await store().claimDispatch(attempt, model)).toBeTypeOf('string');
  });

  it('blocks dispatch and result staging when result TTL index setup fails', async () => {
    const attempt = await store().register(input);
    const db = mongoose.connection.db!;
    const getCollection = db.collection.bind(db);
    const results = getCollection(EmailAnalysisResult.collection.name);
    vi.spyOn(db, 'collection').mockImplementation((...args) =>
      args[0] === EmailAnalysisResult.collection.name ? results : getCollection(...args)
    );
    vi.spyOn(results, 'createIndex').mockRejectedValue(new Error('result TTL unavailable'));
    await expect(store().register(input)).rejects.toThrow('result TTL unavailable');
    await expect(store().claimDispatch(attempt, model)).rejects.toThrow('result TTL unavailable');
    await expect(store().stageOutcome(attempt, 'unissued-token', { usage, result })).rejects.toThrow(
      'result TTL unavailable'
    );
    expect(await store().get(emailId, 'analysis')).toMatchObject({ state: 'registered' });
    expect(await EmailAnalysisResult.countDocuments()).toBe(0);
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect(await store().getResult(attempt)).toBeNull();
  });

  it('keeps analysis and triage identities distinct and registration stable', async () => {
    const first = await store().register(input);
    expect(await store().register(input)).toEqual(first);
    const triage = await store().register({ ...input, stage: 'triage' });
    expect(triage._id).not.toBe(first._id);
    expect(triage.requestId).not.toBe(first.requestId);
    expect(triage.usageEventId).not.toBe(first.usageEventId);
  });

  it('allows only one dispatch under concurrent claims and never reclaims an unknown outcome', async () => {
    const attempt = await store().register(input);
    const tokens = await Promise.all([store().claimDispatch(attempt, model), store().claimDispatch(attempt, model)]);
    expect(tokens.filter(Boolean)).toHaveLength(1);
    await EmailAnalysisAttempt.updateOne({ _id: attempt._id }, { $set: { dispatchedAt: new Date(0) } });
    expect(await store().claimDispatch(attempt, model)).toBeNull();
    await expect(store().flushUsage(emailId, 'analysis')).rejects.toThrow(EmailAnalysisRecoveryError);
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it('releases only the owned unsent claim and rejects an old token after redispatch', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    await store().releaseUnsentClaim(attempt, 'foreign-token');
    expect(await store().get(emailId, 'analysis')).toMatchObject({ state: 'dispatched', dispatchToken: token });
    await store().releaseUnsentClaim(attempt, token!);
    const released = await store().get(emailId, 'analysis');
    expect(released).toMatchObject({
      state: 'registered',
      requestId: attempt.requestId,
      usageEventId: attempt.usageEventId,
    });
    for (const field of ['dispatchToken', 'dispatchedAt', 'provider', 'model'])
      expect(released).not.toHaveProperty(field);
    const replacement = await store().claimDispatch(attempt, model);
    expect(replacement).toBeTypeOf('string');
    expect(replacement).not.toBe(token);
    await store().releaseUnsentClaim(attempt, token!);
    expect(await store().get(emailId, 'analysis')).toMatchObject({ state: 'dispatched', dispatchToken: replacement });
  });

  it('does not release an outcome-known or completed claim', async () => {
    const attempt = await stage();
    const saved = await store().get(emailId, 'analysis');
    await store().releaseUnsentClaim(attempt, saved!.dispatchToken!);
    expect(await store().get(emailId, 'analysis')).toMatchObject({ state: 'outcome_known' });
    expect(await store().getResult(attempt)).toEqual(result);
    await store().flushUsage(emailId, 'analysis');
    await store().projectAnalysis(emailId, { summary: result.reply });
    await store().retire(emailId, 'analysis');
    await store().releaseUnsentClaim(attempt, saved!.dispatchToken!);
    expect(await store().get(emailId, 'analysis')).toMatchObject({ state: 'completed' });
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('recovers a committed registration and dispatch after lost acknowledgements', async () => {
    loseNextCommitAcknowledgement();
    const attempt = await store().register(input);
    loseNextCommitAcknowledgement();
    const token = await store().claimDispatch(attempt, model);
    expect(token).toBeTypeOf('string');
    expect((await store().get(emailId, 'analysis'))?.dispatchToken).toBe(token);
    expect(await EmailAnalysisAttempt.countDocuments()).toBe(1);
  });

  it('recovers a durable outcome after its acknowledgement is lost', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    loseNextCommitAcknowledgement();
    await expect(store().stageOutcome(attempt, token!, { usage, result })).rejects.toThrow('lost commit');
    const saved = await store().get(emailId, 'analysis');
    expect(saved?.state).toBe('outcome_known');
    expect(await store().getResult(saved!)).toEqual(result);
    await store().flushUsage(emailId, 'analysis');
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('writes one stable zero-charge organization ledger row after a lost commit acknowledgement', async () => {
    const attempt = await stage();
    loseNextCommitAcknowledgement();
    await expect(store().flushUsage(emailId, 'analysis')).rejects.toThrow('lost commit');
    await store().flushUsage(emailId, 'analysis');
    await store().flushUsage(emailId, 'analysis');
    const events = await UsageEvent.find().lean();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      requestId: attempt.requestId,
      userId,
      ownerId: organizationId,
      ownerType: CreditHolderType.Organization,
      creditsCharged: 0,
      costUsd: usage.costUsd,
    });
    expect(events[0]._id.toString()).toBe(attempt.usageEventId);
    expect((await store().get(emailId, 'analysis'))?.accounting).toBe('recorded');
  });

  it('attributes personal email usage without requiring an organization', async () => {
    const attempt = await store().register({ emailId, userId, stage: 'analysis' });
    const token = await store().claimDispatch(attempt, model);
    await store().stageOutcome(attempt, token!, { usage, result });
    await store().flushUsage(emailId, 'analysis');
    expect(await UsageEvent.findOne().lean()).toMatchObject({ ownerType: CreditHolderType.User, ownerId: userId });
  });

  it('preserves the captured provider usage facts across recovery', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    const native: NonNullable<EmailAnalysisUsageFact['openAiUsageObservations']> = {
      version: 1,
      coverage: 'app_visible_attempts',
      truncated: false,
      invalidCapture: false,
      attempts: [
        {
          attemptId: 'provider-attempt',
          api: 'responses',
          endpoint: 'native_openai',
          capturedAt: '2026-12-01T00:00:00.000Z',
          terminalStatus: 'completed',
          contractStatus: 'admitted',
          inclusiveInput: { provenance: 'reported', value: 10 },
          output: { provenance: 'reported', value: 3 },
          cachedReads: { provenance: 'reported', value: 0 },
          cacheWrites: { provenance: 'not_reported' },
          writes30m: { provenance: 'not_reported' },
          writes12h: { provenance: 'not_reported' },
          partitionStatus: 'unknown',
          issues: [],
          rateBinding: { status: 'unresolved', reason: 'test' },
        },
      ],
    };
    const expectedNative = structuredClone(native);
    const captured = {
      ...usage,
      openAiUsageObservations: native,
      turnUsage: [{ inputTokens: 10, outputTokens: 3, tierKey: 100 }],
      requestMeta: { stopReason: 'end_turn' },
    };
    await store().stageOutcome(attempt, token!, { usage: captured, result });
    captured.turnUsage[0].inputTokens = 900;
    captured.requestMeta.stopReason = 'changed';
    native.attempts[0].inclusiveInput.value = 900;
    await store().flushUsage(emailId, 'analysis');
    expect(await UsageEvent.findOne().lean()).toMatchObject({
      turnUsage: [{ inputTokens: 10, outputTokens: 3, tierKey: 100 }],
      requestMeta: { stopReason: 'end_turn' },
      costUsd: usage.costUsd,
      openAiUsageObservations: expectedNative,
    });
  });

  it('preserves an unmetered outcome as unresolved without inventing usage', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    await store().stageOutcome(attempt, token!, { result });
    expect(await store().flushUsage(emailId, 'analysis')).toMatchObject({ accounting: 'unresolved' });
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect(await store().getResult(attempt)).toEqual(result);
  });

  it('rejects a conflicting usage identity without acknowledging accounting', async () => {
    const attempt = await stage();
    await collection(UsageEvent.collection.name).insertOne({
      _id: new mongoose.Types.ObjectId(attempt.usageEventId),
      requestId: 'different-request',
      costUsd: usage.costUsd,
    });
    await expect(store().flushUsage(emailId, 'analysis')).rejects.toThrow('identity conflict');
    expect((await store().get(emailId, 'analysis'))?.accounting).toBe('pending');
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('rejects charged receipts without recording usage or acknowledging accounting', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    await store().stageOutcome(attempt, token!, { usage: { ...usage, creditsCharged: 1 }, result });
    await expect(store().flushUsage(emailId, 'analysis')).rejects.toThrow('Invalid email usage');
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect((await store().get(emailId, 'analysis'))?.accounting).toBe('pending');
  });

  it.each(['deletedAt', 'deletion.purgeStartedAt', 'accountFilePurge.startedAt'])(
    'fails closed when owner %s is set',
    async field => {
      const attempt = await store().register(input);
      await collection(User.collection.name).updateOne(
        { _id: new mongoose.Types.ObjectId(userId) },
        { $set: { [field]: new Date() } }
      );
      await expect(store().claimDispatch(attempt, model)).rejects.toThrow(EmailAnalysisRecoveryError);
      expect((await store().get(emailId, 'analysis'))?.state).toBe('registered');
    }
  );

  it('rejects a missing organization and source email owner mismatch', async () => {
    await collection(Organization.collection.name).deleteMany({});
    await expect(store().register(input)).rejects.toThrow(EmailAnalysisRecoveryError);
    await collection(IngestedEmailModel.collection.name).updateOne(
      { _id: new mongoose.Types.ObjectId(emailId) },
      { $set: { userId: 'dddddddddddddddddddddddd' } }
    );
    await expect(store().register({ emailId, userId, stage: 'analysis' })).rejects.toThrow(EmailAnalysisRecoveryError);
    expect(await EmailAnalysisAttempt.countDocuments()).toBe(0);
  });

  it('rejects registration without a live source email', async () => {
    await collection(IngestedEmailModel.collection.name).deleteMany({});
    await expect(store().register(input)).rejects.toThrow(EmailAnalysisRecoveryError);
    expect(await EmailAnalysisAttempt.countDocuments()).toBe(0);
  });

  it('does not stage a result after source email deletion', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    await collection(IngestedEmailModel.collection.name).deleteMany({});
    await expect(store().stageOutcome(attempt, token!, { usage, result })).rejects.toThrow(EmailAnalysisRecoveryError);
    expect(await EmailAnalysisResult.countDocuments()).toBe(0);
  });

  it('does not flush usage after source email deletion', async () => {
    await stage();
    await collection(IngestedEmailModel.collection.name).deleteMany({});
    await expect(store().flushUsage(emailId, 'analysis')).rejects.toThrow(EmailAnalysisRecoveryError);
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it('erases child results and prevents delayed dispatch after subject erasure', async () => {
    const attempt = await stage();
    await store().eraseSubject(userId);
    expect(await EmailAnalysisResult.countDocuments()).toBe(0);
    expect(await store().getResult(attempt)).toBeNull();
    const saved = await store().get(emailId, 'analysis');
    expect(saved).toMatchObject({ state: 'erased', accounting: 'unresolved' });
    for (const field of ['emailId', 'userId', 'organizationId', 'requestId', 'usageEventId', 'usage', 'dispatchToken'])
      expect(saved).not.toHaveProperty(field);
    await expect(store().claimDispatch(attempt, model)).rejects.toThrow(EmailAnalysisRecoveryError);
    await expect(store().flushUsage(emailId, 'analysis')).rejects.toThrow(EmailAnalysisRecoveryError);
  });

  it('blocks projection and retirement until accounting is durable', async () => {
    await stage();
    await expect(store().projectAnalysis(emailId, { summary: result.reply })).rejects.toThrow(
      EmailAnalysisRecoveryError
    );
    await expect(store().retire(emailId, 'analysis')).rejects.toThrow(EmailAnalysisRecoveryError);
    expect(
      (await collection(IngestedEmailModel.collection.name).findOne({ _id: new mongoose.Types.ObjectId(emailId) }))
        ?.aiAnalysis
    ).toBeUndefined();
  });

  it('replays projection after a lost acknowledgement without changing ledger identity', async () => {
    const attempt = await stage();
    await store().flushUsage(emailId, 'analysis');
    loseNextCommitAcknowledgement();
    await expect(store().projectAnalysis(emailId, { summary: result.reply })).rejects.toThrow('lost commit');
    await store().projectAnalysis(emailId, { summary: result.reply });
    await store().retire(emailId, 'analysis');
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect((await UsageEvent.findOne().lean())?._id.toString()).toBe(attempt.usageEventId);
    expect(
      (await collection(IngestedEmailModel.collection.name).findOne({ _id: new mongoose.Types.ObjectId(emailId) }))
        ?.aiAnalysis
    ).toEqual({ summary: result.reply });
  });

  it('does not recreate content when subject erasure races outcome staging', async () => {
    const attempt = await store().register(input);
    const token = await store().claimDispatch(attempt, model);
    await Promise.allSettled([store().stageOutcome(attempt, token!, { usage, result }), store().eraseSubject(userId)]);
    expect(await EmailAnalysisResult.countDocuments()).toBe(0);
    expect(await EmailAnalysisAttempt.findById(attempt._id).lean()).toMatchObject({ state: 'erased' });
    await expect(store().projectAnalysis(emailId, { summary: result.reply })).rejects.toThrow(
      EmailAnalysisRecoveryError
    );
  });

  it('erases email children and fails closed when the source email remains physically present', async () => {
    const attempt = await stage();
    await store().eraseEmail(emailId);
    expect(await store().getResult(attempt)).toBeNull();
    expect(await EmailAnalysisAttempt.findById(attempt._id).lean()).toMatchObject({ state: 'erased' });
    await expect(store().stageOutcome(attempt, attempt.dispatchToken!, { usage, result })).rejects.toThrow(
      EmailAnalysisRecoveryError
    );
    await expect(store().projectAnalysis(emailId, { summary: result.reply })).rejects.toThrow(
      EmailAnalysisRecoveryError
    );
    expect(await UsageEvent.countDocuments()).toBe(0);
  });

  it('batch erasure fences owned soft-deleted emails on retry without touching a foreign email', async () => {
    const attempt = await stage();
    const softDeletedId = 'dddddddddddddddddddddddd';
    const foreignEmailId = 'eeeeeeeeeeeeeeeeeeeeeeee';
    const foreignUserId = 'ffffffffffffffffffffffff';
    await collection(User.collection.name).insertOne({ _id: new mongoose.Types.ObjectId(foreignUserId) });
    await collection(IngestedEmailModel.collection.name).insertMany([
      { _id: new mongoose.Types.ObjectId(softDeletedId), userId },
      { _id: new mongoose.Types.ObjectId(foreignEmailId), userId: foreignUserId },
    ]);
    const softDeletedAttempt = await store().register({ ...input, emailId: softDeletedId });
    const foreignAttempt = await store().register({
      emailId: foreignEmailId,
      userId: foreignUserId,
      stage: 'analysis',
    });
    const foreignToken = await store().claimDispatch(foreignAttempt, model);
    await store().stageOutcome(foreignAttempt, foreignToken!, { usage, result });
    await collection(IngestedEmailModel.collection.name).updateOne(
      { _id: new mongoose.Types.ObjectId(softDeletedId) },
      { $set: { deletedAt: new Date() } }
    );
    await store().eraseEmails([emailId, softDeletedId, foreignEmailId], userId);
    await store().eraseEmails([emailId, softDeletedId, foreignEmailId], userId);
    expect(await store().getResult(attempt)).toBeNull();
    expect(await EmailAnalysisAttempt.findById(softDeletedAttempt._id).lean()).toMatchObject({ state: 'erased' });
    await expect(store().claimDispatch(softDeletedAttempt, model)).rejects.toThrow(EmailAnalysisRecoveryError);
    expect(await store().getResult(foreignAttempt)).toEqual(result);
    expect(await store().flushUsage(foreignEmailId, 'analysis')).toMatchObject({
      accounting: 'recorded',
      userId: foreignUserId,
    });
    await collection(IngestedEmailModel.collection.name).updateOne(
      { _id: new mongoose.Types.ObjectId(softDeletedId) },
      { $unset: { deletedAt: '' } }
    );
    await expect(store().register({ emailId: softDeletedId, userId, stage: 'triage' })).rejects.toThrow(
      EmailAnalysisRecoveryError
    );
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('retires recovered results into an anonymous terminal receipt', async () => {
    const attempt = await stage();
    const staged = await EmailAnalysisResult.findById(attempt._id).lean();
    expect(staged?.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect((await EmailAnalysisResult.collection.indexes()).some(index => index.expireAfterSeconds === 0)).toBe(true);
    await store().flushUsage(emailId, 'analysis');
    await store().projectAnalysis(emailId, { summary: result.reply });
    await store().retire(emailId, 'analysis');
    const saved = await store().get(emailId, 'analysis');
    expect(saved).toMatchObject({ state: 'completed', accounting: 'recorded' });
    for (const field of ['emailId', 'userId', 'organizationId', 'requestId', 'usageEventId', 'usage', 'dispatchToken'])
      expect(saved).not.toHaveProperty(field);
    expect(await store().getResult(attempt)).toBeNull();
    expect(await store().claimDispatch(attempt, model)).toBeNull();
  });
});
