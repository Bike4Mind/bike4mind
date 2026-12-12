import { beforeAll, afterAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { User, Organization, OrgFeedbackSummaryJob, UsageEvent, adminSettingsRepository } from '@bike4mind/database';
import { ModelBackend, ChatModels, type ModelInfo } from '@bike4mind/common';
import {
  orgFeedbackSummaryAttemptStore as attempts,
  OrgFeedbackSummaryAttempt,
  OrgFeedbackSummaryResult,
  OrgFeedbackSummarySubjectFence,
} from '@bike4mind/database/models/social/OrgFeedbackSummaryAttemptModel';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const h = vi.hoisted(() => ({
  upload: vi.fn(),
  progress: vi.fn(),
  complete: vi.fn(),
  models: vi.fn(),
  report: vi.fn(),
}));
vi.mock('sst', () => ({
  Resource: { appFilesBucket: { name: 'test' }, websocket: { managementEndpoint: 'http://test' } },
}));
vi.mock('@bike4mind/fab-pipeline', () => ({
  S3Storage: class {
    upload = h.upload;
  },
}));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: h.progress }));
vi.mock('@bike4mind/services', () => ({ apiKeyService: { getEffectiveLLMApiKeys: async () => ({}) } }));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: h.models,
  getLlmByModel: () => ({ complete: h.complete }),
}));
vi.mock('@bike4mind/database', async original => ({
  ...(await original<typeof import('@bike4mind/database')>()),
  orgFeedbackReport: h.report,
}));
vi.mock('@bike4mind/database/infra', () => ({
  organizationRepository: { findMemberUserIds: async () => ({ userIds: [], aclOnly: [], stampOnly: [] }) },
}));
import { runOrgFeedbackSummary } from './orgFeedbackSummary';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
const model: ModelInfo = {
  id: ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
  name: 'Fixture',
  type: 'text',
  backend: ModelBackend.Bedrock,
  contextWindow: 100000,
  max_tokens: 2000,
  pricing: { 0: { input: 1e-6, output: 2e-6 } },
};
let mongo: Awaited<ReturnType<typeof createMongoReplSet>>;
let message: {
  jobType: 'orgFeedbackSummary';
  summaryJobId: string;
  organizationId: string;
  userId: string;
  startDate: string;
  endDate: string;
};
const run = () => runOrgFeedbackSummary(message, logger as never);
const rawEvents = () => mongoose.connection.db!.collection(UsageEvent.collection.name);
beforeAll(async () => {
  mongo = await createMongoReplSet();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  for (const model of [
    User,
    Organization,
    OrgFeedbackSummaryJob,
    UsageEvent,
    OrgFeedbackSummaryAttempt,
    OrgFeedbackSummaryResult,
    OrgFeedbackSummarySubjectFence,
  ]) {
    await model.createCollection();
  }
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  vi.clearAllMocks();
  const user = new mongoose.Types.ObjectId();
  const org = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: user, username: `fixture-${user}`, email: `${user}@example.invalid` });
  await Organization.collection.insertOne({ _id: org, userId: String(user), personal: false, name: 'Fixture' });
  message = {
    jobType: 'orgFeedbackSummary',
    summaryJobId: randomUUID(),
    organizationId: String(org),
    userId: String(user),
    startDate: '2026-08-01T00:00:00.000Z',
    endDate: '2026-08-31T23:59:59.999Z',
  };
  await OrgFeedbackSummaryJob.create({
    ...message,
    requestedBy: message.userId,
    startDate: new Date(message.startDate),
    endDate: new Date(message.endDate),
    status: 'pending',
    activeKey: 'active',
  });
  vi.spyOn(adminSettingsRepository, 'getSettingsValue').mockResolvedValue(undefined);
  h.models.mockResolvedValue([model]);
  h.upload.mockResolvedValue(undefined);
  h.progress.mockResolvedValue(undefined);
  h.report.mockResolvedValue({
    range: { from: message.startDate, to: message.endDate },
    totals: { count: 1 },
    byType: [],
    byStatus: [],
    bySubject: [],
    byTag: [],
    byDay: [],
  });
  h.complete.mockImplementation(async (_m, _messages, options, callback) => {
    expect(options.retryMode).toBe('single-attempt');
    await callback(['Controlled summary'], { inputTokens: 20, outputTokens: 4 });
  });
});
it('recovers a real native usage insert rejection with one provider dispatch', async () => {
  const original = mongoose.mongo.Collection.prototype.insertOne;
  let rejected = false;
  vi.spyOn(mongoose.mongo.Collection.prototype, 'insertOne').mockImplementation(async function (
    this: mongoose.mongo.Collection,
    document,
    options
  ) {
    if (this.collectionName === UsageEvent.collection.name && !rejected) {
      rejected = true;
      throw new Error('injected native insert rejection');
    }
    return original.call(this, document, options);
  });
  await expect(run()).rejects.toThrow('injected native insert rejection');
  expect((await attempts.get(message.summaryJobId))?.accounting).toBe('pending');
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(0);
  await run();
  expect(h.complete).toHaveBeenCalledOnce();
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(1);
  expect((await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }))?.status).toBe('completed');
});
it('recovers a committed ledger transaction with a lost acknowledgement without inserting or inferring twice', async () => {
  const start = mongoose.connection.startSession.bind(mongoose.connection);
  let lost = false;
  vi.spyOn(mongoose.connection, 'startSession').mockImplementation(async options => {
    const session = await start(options);
    const transaction = session.withTransaction.bind(session);
    vi.spyOn(session, 'withTransaction').mockImplementation(async (...args) => {
      const result = await transaction(...args);
      if (!lost && (await rawEvents().countDocuments({ ownerId: message.organizationId }))) {
        lost = true;
        throw new Error('injected commit acknowledgement loss');
      }
      return result;
    });
    return session;
  });
  await expect(run()).rejects.toThrow('injected commit acknowledgement loss');
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(1);
  await run();
  expect(h.complete).toHaveBeenCalledOnce();
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(1);
});
it('redelivers after a successful upload whose acknowledgement was lost without another provider call', async () => {
  let objects = 0;
  h.upload.mockImplementationOnce(async () => {
    objects++;
    throw new Error('upload acknowledgement lost');
  });
  await expect(run()).rejects.toThrow('upload acknowledgement lost');
  h.upload.mockImplementation(async () => {
    objects++;
  });
  await run();
  expect(objects).toBe(2);
  expect(h.complete).toHaveBeenCalledOnce();
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(1);
});
it('does not downgrade a completed Mongo job after its write acknowledgement is lost', async () => {
  const update = OrgFeedbackSummaryJob.updateOne.bind(OrgFeedbackSummaryJob);
  let lost = false;
  vi.spyOn(OrgFeedbackSummaryJob, 'updateOne').mockImplementation((...args) => {
    const query = update(...args);
    if (!lost && args[1]?.status === 'completed') {
      lost = true;
      const exec = query.exec.bind(query);
      query.exec = async (...execArgs) => {
        await exec(...execArgs);
        throw new Error('completion acknowledgement lost');
      };
    }
    return query;
  });
  await expect(run()).rejects.toThrow('completion acknowledgement lost');
  expect((await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }))?.status).toBe('completed');
  await run();
  expect(h.complete).toHaveBeenCalledOnce();
  expect(h.upload).toHaveBeenCalledOnce();
});
it('allows one real concurrent dispatch and keeps the winner processing', async () => {
  const provider = Promise.withResolvers<void>();
  h.complete.mockImplementation(async (_m, _msgs, _opts, callback) => {
    await provider.promise;
    await callback(['Summary'], { inputTokens: 20, outputTokens: 4 });
  });
  const winner = run();
  await vi.waitFor(() => expect(h.complete).toHaveBeenCalledOnce());
  await run();
  expect((await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }))?.status).toBe('processing');
  expect(h.progress.mock.calls.some(call => call[2].status === 'failed')).toBe(false);
  provider.resolve();
  await winner;
  expect(h.complete).toHaveBeenCalledOnce();
});
it('retains an unresolved dispatch when outcome persistence fails, without repeating paid inference', async () => {
  const original = mongoose.mongo.Collection.prototype.insertOne;
  vi.spyOn(mongoose.mongo.Collection.prototype, 'insertOne').mockImplementation(async function (
    this: mongoose.mongo.Collection,
    document,
    options
  ) {
    if (this.collectionName === OrgFeedbackSummaryResult.collection.name)
      throw new Error('outcome persistence unavailable');
    return original.call(this, document, options);
  });
  await expect(run()).rejects.toThrow('outcome persistence unavailable');
  await OrgFeedbackSummaryAttempt.collection.updateOne(
    { summaryJobId: message.summaryJobId },
    { $set: { dispatchedAt: new Date(Date.now() - 180000) } }
  );
  await expect(run()).rejects.toThrow('Provider outcome is unresolved');
  expect(h.complete).toHaveBeenCalledOnce();
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(0);
});
it('prevents personal-organization usage resurrection after the purge marker and row deletion', async () => {
  h.upload.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(run()).rejects.toThrow('storage unavailable');
  await User.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(message.userId) },
    { $set: { 'deletion.purgeStartedAt': new Date() } }
  );
  await rawEvents().deleteMany({ ownerId: message.organizationId });
  await attempts.eraseSubject(message.userId);
  await expect(run()).rejects.toThrow('erased');
  expect(h.complete).toHaveBeenCalledOnce();
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(0);
  const receipt = await attempts.get(message.summaryJobId);
  expect(receipt?.state).toBe('erased');
  expect(JSON.stringify(receipt)).not.toMatch(
    new RegExp(`${message.userId}|${message.organizationId}|Controlled summary`)
  );
});
it('recovers pending recording even after the presentation job has expired', async () => {
  const flush = vi.spyOn(attempts, 'flushUsage').mockRejectedValueOnce(new Error('ledger unavailable'));
  await expect(run()).rejects.toThrow('ledger unavailable');
  flush.mockRestore();
  await OrgFeedbackSummaryJob.deleteOne({ summaryJobId: message.summaryJobId });
  await run();
  expect(h.complete).toHaveBeenCalledOnce();
  expect(await rawEvents().countDocuments({ ownerId: message.organizationId })).toBe(1);
  expect(h.upload).not.toHaveBeenCalled();
  const receipt = await attempts.get(message.summaryJobId);
  expect(receipt?.state).toBe('completed');
  expect(JSON.stringify(receipt)).not.toMatch(
    new RegExp(`${message.userId}|${message.organizationId}|${message.summaryJobId}`)
  );
});
it('does not release the winner window when a stale registered delivery fails before claiming', async () => {
  const stalledReport = Promise.withResolvers<unknown>();
  const provider = Promise.withResolvers<void>();
  h.report.mockImplementationOnce(() => stalledReport.promise);
  h.complete.mockImplementation(async (_m, _msgs, _opts, callback) => {
    await provider.promise;
    await callback(['Summary'], { inputTokens: 20, outputTokens: 4 });
  });
  const loserOutcome = run().catch(error => error);
  await vi.waitFor(() => expect(h.report).toHaveBeenCalledOnce());
  const winner = run();
  await vi.waitFor(() => expect(h.complete).toHaveBeenCalledOnce());
  stalledReport.reject(new Error('pre-claim report failed'));
  expect(await loserOutcome).toMatchObject({ message: 'pre-claim report failed' });
  expect(await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }).lean()).toMatchObject({
    status: 'processing',
    activeKey: 'active',
  });
  expect(h.progress.mock.calls.some(call => call[2].status === 'failed')).toBe(false);
  provider.resolve();
  await winner;
});
it('does not downgrade completion when a stale registered delivery resumes after the winner finishes', async () => {
  const stalledReport = Promise.withResolvers<unknown>();
  const report = {
    range: { from: message.startDate, to: message.endDate },
    totals: { count: 1 },
    byType: [],
    byStatus: [],
    bySubject: [],
    byTag: [],
    byDay: [],
  };
  h.report.mockImplementationOnce(() => stalledReport.promise);
  const loser = run();
  await vi.waitFor(() => expect(h.report).toHaveBeenCalledOnce());
  await run();
  expect(await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }).lean()).toMatchObject({
    status: 'completed',
  });
  stalledReport.resolve(report);
  await loser;
  expect(await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }).lean()).toMatchObject({
    status: 'completed',
  });
  expect(h.complete).toHaveBeenCalledOnce();
  expect(h.upload).toHaveBeenCalledOnce();
});

it('does not let a pre-claim loser fail a winner with a durable outcome awaiting storage', async () => {
  const stalledReport = Promise.withResolvers<unknown>();
  const upload = Promise.withResolvers<void>();
  h.report.mockImplementationOnce(() => stalledReport.promise);
  h.upload.mockImplementationOnce(() => upload.promise);
  const loserOutcome = run().catch(error => error);
  await vi.waitFor(() => expect(h.report).toHaveBeenCalledOnce());
  const winner = run();
  await vi.waitFor(() => expect(h.upload).toHaveBeenCalledOnce());
  expect(await attempts.get(message.summaryJobId)).toMatchObject({ state: 'outcome_known', accounting: 'recorded' });
  stalledReport.reject(new Error('stale pre-claim report failed'));
  expect(await loserOutcome).toMatchObject({ message: 'stale pre-claim report failed' });
  expect(await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }).lean()).toMatchObject({
    status: 'processing',
    activeKey: 'active',
  });
  expect(h.progress.mock.calls.some(call => call[2].status === 'failed')).toBe(false);
  upload.resolve();
  await winner;
  expect(h.complete).toHaveBeenCalledOnce();
  expect(await OrgFeedbackSummaryJob.findOne({ summaryJobId: message.summaryJobId }).lean()).toMatchObject({
    status: 'completed',
  });
});
