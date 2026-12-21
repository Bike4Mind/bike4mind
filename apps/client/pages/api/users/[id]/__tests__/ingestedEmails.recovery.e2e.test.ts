import { beforeAll, afterAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import {
  User,
  Organization,
  IngestedEmailModel,
  UsageEvent,
  EmailAnalysisAttempt,
  EmailAnalysisResult,
  EmailAnalysisSubjectFence,
  emailAnalysisAttemptStore as attempts,
} from '@bike4mind/database';
import { ModelBackend } from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../../packages/database/src/__test__/createMongoServer';
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const methods: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method: string }, res: unknown) => methods[req.method](req, res), {
      get: (fn: (req: unknown, res: unknown) => unknown) => {
        methods.GET = fn;
        return chain;
      },
      delete: (fn: (req: unknown, res: unknown) => unknown) => {
        methods.DELETE = fn;
        return chain;
      },
    });
    return chain;
  },
}));
import handler from '@pages/api/users/[id]/ingested-emails';
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let mongo: Awaited<ReturnType<typeof createMongoReplSet>>;
let userId: string;
let orgId: string;
let emailId: string;
const invoke = handler as unknown as (req: unknown, res: unknown) => Promise<void>;
const model = { id: 'fixture-model', backend: ModelBackend.Bedrock };
const usage = {
  feature: 'operations' as const,
  source: 'system' as const,
  provider: ModelBackend.Bedrock,
  model: model.id,
  inputTokens: 20,
  outputTokens: 4,
  costUsd: 0.000028,
  creditsCharged: 0,
};
const request = (ids = [emailId]) => {
  const { req, res } = createMocks({ method: 'DELETE', query: { id: userId }, body: { emailIds: ids } });
  Object.assign(req, { user: { id: userId, isAdmin: false } });
  return { req, res };
};
const stage = async () => {
  const attempt = await attempts.register({ emailId, userId, organizationId: orgId, stage: 'analysis' });
  const token = await attempts.claimDispatch(attempt, model);
  return { attempt, token: token! };
};
beforeAll(async () => {
  mongo = await createMongoReplSet();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  for (const model of [
    User,
    Organization,
    IngestedEmailModel,
    UsageEvent,
    EmailAnalysisAttempt,
    EmailAnalysisResult,
    EmailAnalysisSubjectFence,
  ])
    await model.createCollection();
  await EmailAnalysisResult.createIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  const user = new mongoose.Types.ObjectId();
  const org = new mongoose.Types.ObjectId();
  userId = String(user);
  orgId = String(org);
  await User.collection.insertOne({ _id: user, username: `fixture-${userId}`, email: `${userId}@example.invalid` });
  await Organization.collection.insertOne({ _id: org, userId, name: 'Fixture', personal: false });
  const email = await IngestedEmailModel.create({
    userId,
    messageId: `message-${userId}`,
    threadId: `thread-${userId}`,
    from: 'sender@example.invalid',
    to: ['owner@example.invalid'],
    subject: 'Fixture',
    date: new Date(),
    receivedAt: new Date(),
  });
  emailId = String(email._id);
});
it('deletes retained generated text immediately without a subsequent worker replay', async () => {
  const { attempt, token } = await stage();
  await attempts.stageOutcome(attempt, token, { usage, result: { reply: 'Private generated result' } });
  expect(await attempts.getResult(attempt)).not.toBeNull();
  const { req, res } = request();
  await invoke(req, res);
  expect(res._getStatusCode()).toBe(200);
  expect(await IngestedEmailModel.findById(emailId)).toBeNull();
  expect(await attempts.getResult(attempt)).toBeNull();
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('erased');
  expect((await attempts.get(emailId, 'analysis'))?.userId).toBeUndefined();
  expect(await UsageEvent.countDocuments({ userId })).toBe(0);
});
it('fences a claimed provider call before deleting the original source', async () => {
  const { attempt, token } = await stage();
  const { req, res } = request();
  await invoke(req, res);
  expect(res._getStatusCode()).toBe(200);
  await expect(
    attempts.stageOutcome(attempt, token, { usage, result: { reply: 'Late private result' } })
  ).rejects.toThrow('Email is erased');
  expect(await attempts.getResult(attempt)).toBeNull();
});
it('does not erase another owner receipt when foreign email ids are included', async () => {
  const { attempt, token } = await stage();
  await attempts.stageOutcome(attempt, token, { usage, result: { reply: 'Owner result' } });
  const ownerId = userId;
  userId = String(new mongoose.Types.ObjectId());
  const { req, res } = request();
  await invoke(req, res);
  expect(res._getJSONData()).toMatchObject({ deletedCount: 0 });
  expect((await attempts.get(emailId, 'analysis'))?.userId).toBe(ownerId);
  expect(await attempts.getResult(attempt)).not.toBeNull();
});
it('leaves the source intact when recovery fencing fails', async () => {
  const { attempt, token } = await stage();
  await attempts.stageOutcome(attempt, token, { usage, result: { reply: 'Retained result' } });
  vi.spyOn(attempts, 'eraseEmails').mockRejectedValueOnce(new Error('fence unavailable'));
  const { req, res } = request();
  await expect(invoke(req, res)).rejects.toThrow('fence unavailable');
  expect(await IngestedEmailModel.findById(emailId)).not.toBeNull();
  expect(await attempts.getResult(attempt)).not.toBeNull();
});
it('serializes actual late outcome persistence against inbox deletion', async () => {
  const { attempt, token } = await stage();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = mongoose.mongo.Collection.prototype.updateOne;
  let paused = false;
  vi.spyOn(mongoose.mongo.Collection.prototype, 'updateOne').mockImplementation(async function (
    this: mongoose.mongo.Collection,
    filter,
    update,
    options
  ) {
    if (!paused && this.collectionName === EmailAnalysisSubjectFence.collection.name && filter.erased === false) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return original.call(this, filter, update, options);
  });
  const pending = attempts.stageOutcome(attempt, token, { usage, result: { reply: 'Late generated text' } });
  const rejected = expect(pending).rejects.toThrow();
  await entered.promise;
  const { req, res } = request();
  await invoke(req, res);
  release.resolve();
  await rejected;
  expect(res._getStatusCode()).toBe(200);
  expect(await attempts.getResult(attempt)).toBeNull();
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('erased');
});
