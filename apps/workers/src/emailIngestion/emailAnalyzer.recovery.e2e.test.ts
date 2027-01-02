import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { Context, Handler, SQSEvent } from 'aws-lambda';
import {
  AdminSettings,
  User,
  Organization,
  UsageEvent,
  IngestedEmailModel,
  EmailTriageItemModel,
  EmailAnalysisAttempt,
  EmailAnalysisResult,
  EmailAnalysisSubjectFence,
  emailAnalysisAttemptStore as attempts,
  adminSettingsRepository,
  assistantBriefRepository,
  emailTriageItemRepository,
} from '@bike4mind/database';
import { ChatModels, CreditHolderType, ModelBackend, type ModelInfo } from '@bike4mind/common';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
const h = vi.hoisted(() => ({
  complete: vi.fn(),
  backend: vi.fn(),
  models: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn(), updateMetadata: vi.fn() },
}));
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger:
    (fn: (event: SQSEvent, context: Context, logger: unknown) => Promise<void>) =>
    (event: SQSEvent, context: Context) =>
      fn(event, context, h.logger),
}));
vi.mock('@bike4mind/services', async original => ({
  ...(await original<typeof import('@bike4mind/services')>()),
  apiKeyService: { getEffectiveLLMApiKeys: async () => ({}) },
}));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: h.models,
  getLlmByModel: h.backend,
}));
import { dispatch } from './emailAnalyzer';
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let mongo: Awaited<ReturnType<typeof createMongoReplSet>>;
let emailId: string;
let userId: string;
let orgId: string;
let settings: Record<string, unknown>;
const model: ModelInfo = {
  id: ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
  backend: ModelBackend.Bedrock,
  name: 'Fixture',
  type: 'text',
  contextWindow: 100000,
  max_tokens: 2000,
  pricing: { 0: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6, cache_write: 1.25e-6 } },
};
const analysis = {
  summary: 'Fixture summary',
  entities: { companies: [], people: [], products: [], technologies: [] },
  sentiment: 'neutral',
  actionItems: [],
  privacyRecommendation: 'private',
  embargoDetected: false,
  suggestedTags: [],
};
const triage = { kind: 'fyi', summary: 'Fixture triage' };
const usage = {
  inputTokens: 20,
  outputTokens: 4,
  cacheReadInputTokens: 3,
  cacheCreationInputTokens: 2,
  stopReason: 'end_turn',
};
const run = (remaining: number | (() => number) = 120000) =>
  (dispatch as Handler<SQSEvent, void>)(
    { Records: [{ body: JSON.stringify({ emailId }) }] } as SQSEvent,
    { getRemainingTimeInMillis: () => (typeof remaining === 'function' ? remaining() : remaining) } as Context,
    vi.fn()
  );
const events = () => mongoose.connection.db!.collection(UsageEvent.collection.name);
const countEvents = () => events().countDocuments({ userId });
const stages = () => h.complete.mock.calls.map(([, , options]) => options.maxTokens);
beforeAll(async () => {
  mongo = await createMongoReplSet();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  for (const model of [
    User,
    Organization,
    UsageEvent,
    IngestedEmailModel,
    EmailTriageItemModel,
    EmailAnalysisAttempt,
    EmailAnalysisResult,
    EmailAnalysisSubjectFence,
  ])
    await model.createCollection();
  await EmailTriageItemModel.createIndexes();
  await EmailAnalysisResult.createIndexes();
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
  userId = String(user);
  orgId = String(org);
  await User.collection.insertOne({
    _id: user,
    username: `fixture-${userId}`,
    email: `${userId}@example.invalid`,
    organizationId: orgId,
  });
  await Organization.collection.insertOne({ _id: org, userId, name: 'Fixture', personal: false });
  const email = await IngestedEmailModel.create({
    userId,
    organizationId: orgId,
    messageId: `fixture-${userId}`,
    threadId: `thread-${userId}`,
    from: 'sender@example.invalid',
    to: ['owner@example.invalid'],
    subject: 'Fixture',
    date: new Date(),
    receivedAt: new Date(),
    bodyText: 'Fixture body',
  });
  emailId = String(email._id);
  settings = { EnableEmailAnalysis: true, EnableEmailTriage: true, EmailAnalysisModel: model.id };
  vi.spyOn(adminSettingsRepository, 'getSettingsValue').mockImplementation(async name => settings[name] as never);
  h.models.mockResolvedValue([model]);
  h.backend.mockReturnValue({ complete: h.complete, supportsSingleAttempt: true });
  h.complete.mockImplementation(async (_model, _messages, options, callback) => {
    expect(options.retryMode).toBe('single-attempt');
    expect(options.stream).toBe(false);
    await callback([JSON.stringify(options.maxTokens === 2000 ? analysis : triage)], usage);
  });
});
it('records both stages with frozen native pricing and zero-credit organization attribution', async () => {
  await run();
  await run();
  expect(stages()).toEqual([2000, 1200]);
  const rows = await events().find({ userId }).toArray();
  expect(rows).toHaveLength(2);
  for (const row of rows)
    expect(row).toMatchObject({
      ownerId: orgId,
      ownerType: CreditHolderType.Organization,
      source: 'system',
      feature: 'operations',
      provider: model.backend,
      model: model.id,
      inputTokens: 20,
      outputTokens: 4,
      cachedInputTokens: 3,
      cacheWriteTokens: 2,
      creditsCharged: 0,
    });
  expect(await EmailTriageItemModel.countDocuments({ emailId })).toBe(1);
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('completed');
  expect((await attempts.get(emailId, 'triage'))?.state).toBe('completed');
  expect(JSON.stringify(rows)).not.toMatch(/Fixture body|sender@example/);
});
it.each([
  { storedLimit: '', expectedCalls: [2000, 1200] },
  { storedLimit: 0, expectedCalls: [] },
])('uses the effective cap when the stored value is $storedLimit', async ({ storedLimit, expectedCalls }) => {
  const { insertedId } = await AdminSettings.collection.insertOne({
    settingName: 'MaxDailyEmailAnalyses',
    settingValue: storedLimit,
  });
  vi.mocked(adminSettingsRepository.getSettingsValue).mockImplementation(async name =>
    name === 'MaxDailyEmailAnalyses'
      ? ((await adminSettingsRepository.getSettingsValueWithSource(name)).value as never)
      : (settings[name] as never)
  );
  try {
    await run();
    expect(stages()).toEqual(expectedCalls);
  } finally {
    await AdminSettings.collection.deleteOne({ _id: insertedId });
  }
});
it.each(['analysis', 'triage'] as const)(
  'repairs a rejected %s ledger insert without repeating either paid stage',
  async stage => {
    const original = mongoose.mongo.Collection.prototype.insertOne;
    let rejected = false;
    vi.spyOn(mongoose.mongo.Collection.prototype, 'insertOne').mockImplementation(async function (
      this: mongoose.mongo.Collection,
      document,
      options
    ) {
      const count = await events().countDocuments({ userId });
      if (this.collectionName === UsageEvent.collection.name && !rejected && count === (stage === 'analysis' ? 0 : 1)) {
        rejected = true;
        throw new Error('injected usage rejection');
      }
      return original.call(this, document, options);
    });
    await expect(run()).rejects.toThrow('injected usage rejection');
    expect((await attempts.get(emailId, stage))?.accounting).toBe('pending');
    await run();
    expect(stages()).toEqual([2000, 1200]);
    expect(await countEvents()).toBe(2);
  }
);
it('recovers a real committed ledger transaction whose acknowledgement was lost', async () => {
  const start = mongoose.connection.startSession.bind(mongoose.connection);
  let lost = false;
  vi.spyOn(mongoose.connection, 'startSession').mockImplementation(async options => {
    const session = await start(options);
    const transaction = session.withTransaction.bind(session);
    vi.spyOn(session, 'withTransaction').mockImplementation(async (...args) => {
      const result = await transaction(...args);
      if (!lost && (await countEvents())) {
        lost = true;
        throw new Error('ledger acknowledgement lost');
      }
      return result;
    });
    return session;
  });
  await expect(run()).rejects.toThrow('ledger acknowledgement lost');
  expect(await countEvents()).toBe(1);
  await run();
  expect(stages()).toEqual([2000, 1200]);
  expect(await countEvents()).toBe(2);
});
it('reconciles a saved provider outcome whose acknowledgement was lost without dispatching again', async () => {
  const stage = attempts.stageOutcome.bind(attempts);
  vi.spyOn(attempts, 'stageOutcome').mockImplementationOnce(async (...args) => {
    await stage(...args);
    throw new Error('outcome acknowledgement lost');
  });
  await run();
  expect(stages()).toEqual([2000, 1200]);
  expect(await countEvents()).toBe(2);
});
it.each(['analysis', 'triage'] as const)(
  'replays a saved %s result after actual native projection failure',
  async stage => {
    const originalInsert = mongoose.mongo.Collection.prototype.insertOne;
    const originalUpdate = mongoose.mongo.Collection.prototype.updateOne;
    let rejected = false;
    vi.spyOn(mongoose.mongo.Collection.prototype, 'insertOne').mockImplementation(async function (
      this: mongoose.mongo.Collection,
      document,
      options
    ) {
      if (stage === 'triage' && this.collectionName === EmailTriageItemModel.collection.name && !rejected) {
        rejected = true;
        throw new Error('projection rejected');
      }
      return originalInsert.call(this, document, options);
    });
    vi.spyOn(mongoose.mongo.Collection.prototype, 'updateOne').mockImplementation(async function (
      this: mongoose.mongo.Collection,
      filter,
      update,
      options
    ) {
      if (
        stage === 'analysis' &&
        this.collectionName === IngestedEmailModel.collection.name &&
        '$set' in update &&
        'aiAnalysis' in update.$set &&
        !rejected
      ) {
        rejected = true;
        throw new Error('projection rejected');
      }
      return originalUpdate.call(this, filter, update, options);
    });
    await expect(run()).rejects.toThrow('projection rejected');
    expect((await attempts.get(emailId, stage))?.projected).toBe(false);
    expect(await attempts.getResult((await attempts.get(emailId, stage))!)).not.toBeNull();
    await run();
    expect(stages()).toEqual([2000, 1200]);
    expect(await countEvents()).toBe(2);
  }
);
it('does not repeat analysis after its successful projection acknowledgement is lost', async () => {
  const project = attempts.projectAnalysis.bind(attempts);
  vi.spyOn(attempts, 'projectAnalysis').mockImplementationOnce(async (...args) => {
    await project(...args);
    throw new Error('analysis acknowledgement lost');
  });
  await expect(run()).rejects.toThrow('analysis acknowledgement lost');
  expect((await IngestedEmailModel.findById(emailId))?.aiAnalysis?.summary).toBe(analysis.summary);
  await run();
  expect(stages()).toEqual([2000, 1200]);
  expect(await countEvents()).toBe(2);
});
it('projects the saved Gemini analysis after redelivery without calling the configured model again', async () => {
  const modelId = ChatModels.GEMINI_3_8_FLASH;
  settings.EmailAnalysisModel = modelId;
  settings.EnableEmailTriage = false;
  h.models.mockResolvedValue([{ ...model, id: modelId, backend: ModelBackend.Gemini }]);
  const projectionError = new Error('injected analysis projection interruption');
  vi.spyOn(attempts, 'projectAnalysis').mockRejectedValueOnce(projectionError);

  await expect(run()).rejects.toBe(projectionError);
  expect(await attempts.get(emailId, 'analysis')).toMatchObject({ state: 'outcome_known', accounting: 'recorded' });
  expect((await IngestedEmailModel.findById(emailId))?.aiAnalysis).toBeUndefined();

  await run();

  expect(h.complete).toHaveBeenCalledExactlyOnceWith(
    modelId,
    expect.any(Array),
    expect.objectContaining({ retryMode: 'single-attempt', stream: false }),
    expect.any(Function)
  );
  expect((await IngestedEmailModel.findById(emailId))?.aiAnalysis).toMatchObject({
    summary: analysis.summary,
    model: modelId,
  });
  expect(await attempts.get(emailId, 'analysis')).toMatchObject({ state: 'completed' });
  expect(await events().find({ userId }).toArray()).toMatchObject([{ model: modelId, provider: ModelBackend.Gemini }]);
});
it('acknowledges a configured adapter without single-attempt support before claiming dispatch', async () => {
  h.backend.mockReturnValueOnce({ complete: h.complete });

  await expect(run()).resolves.toBeUndefined();

  expect(h.logger.error).toHaveBeenCalledWith('Configured email adapter does not support single-attempt recovery', {
    backend: model.backend,
    model: model.id,
  });
  expect(h.complete).not.toHaveBeenCalled();
  expect(await attempts.get(emailId, 'analysis')).toMatchObject({ state: 'registered' });
});
it('keeps provider dispatch unresolved if no outcome could be saved', async () => {
  vi.spyOn(attempts, 'stageOutcome').mockRejectedValueOnce(new Error('outcome storage unavailable'));
  await expect(run()).rejects.toThrow('outcome storage unavailable');
  await EmailAnalysisAttempt.updateOne({ emailId, stage: 'analysis' }, { $set: { dispatchedAt: new Date(0) } });
  await expect(run()).rejects.toThrow('outcome is unresolved');
  expect(h.logger.error).toHaveBeenCalledWith('Email model stage is stuck with an unresolved dispatch', {
    stage: 'analysis',
  });
  expect(stages()).toEqual([2000]);
  expect(await countEvents()).toBe(0);
});
it('surfaces a stale claim when dispatch ownership was never acknowledged to the worker', async () => {
  const claim = attempts.claimDispatch.bind(attempts);
  vi.spyOn(attempts, 'claimDispatch').mockImplementationOnce(async (...args) => {
    await claim(...args);
    throw new Error('injected lost claim acknowledgement');
  });

  await expect(run()).rejects.toThrow('injected lost claim acknowledgement');
  expect(h.complete).not.toHaveBeenCalled();
  await EmailAnalysisAttempt.updateOne({ emailId, stage: 'analysis' }, { $set: { dispatchedAt: new Date(0) } });

  await expect(run()).rejects.toThrow('Email dispatch outcome is unresolved');
  expect(h.logger.error).toHaveBeenCalledWith('Email model stage is stuck with an unresolved dispatch', {
    stage: 'analysis',
  });
  expect(h.complete).not.toHaveBeenCalled();
});
it('does not dispatch when the organization disappears after it was chosen to pay', async () => {
  const getSettingsValue = adminSettingsRepository.getSettingsValue.bind(adminSettingsRepository);
  vi.spyOn(adminSettingsRepository, 'getSettingsValue').mockImplementationOnce(async (...args) => {
    await Organization.deleteOne({ _id: orgId });
    return getSettingsValue(...args);
  });
  await expect(run()).rejects.toThrow('organization is unavailable');
  expect(h.complete).not.toHaveBeenCalled();
  expect(await countEvents()).toBe(0);
});
it('fails closed to concurrent SQS delivery before any second provider dispatch', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.complete.mockImplementationOnce(async (_m, _messages, _options, callback) => {
    entered.resolve();
    await release.promise;
    await callback([JSON.stringify(analysis)], usage);
  });
  const winner = Promise.resolve(run());
  await entered.promise;
  await expect(run()).rejects.toThrow('outcome is unresolved');
  expect(h.logger.error).not.toHaveBeenCalled();
  expect(stages()).toEqual([2000]);
  release.resolve();
  await winner;
  expect(stages()).toEqual([2000, 1200]);
  expect(await countEvents()).toBe(2);
});
it('retries failed triage cleanup after source deletion without calling the model again', async () => {
  const project = attempts.projectTriage.bind(attempts);
  vi.spyOn(attempts, 'projectTriage').mockImplementationOnce(async (...args) => {
    const stored = await project(...args);
    await IngestedEmailModel.deleteMany({ _id: emailId, userId });
    return stored;
  });
  vi.spyOn(emailTriageItemRepository, 'deleteByEmailIds').mockRejectedValueOnce(new Error('cleanup unavailable'));
  const removeBriefItems = vi.spyOn(assistantBriefRepository, 'removeEmailSourcedItems');

  await expect(run()).rejects.toThrow('Deleted email triage cleanup requires recovery');
  expect(removeBriefItems).toHaveBeenCalledWith(userId, [emailId]);
  expect(await EmailTriageItemModel.countDocuments({ emailId })).toBe(1);
  expect(await attempts.get(emailId, 'triage')).toMatchObject({ state: 'outcome_known', projected: true });

  await run();
  expect(await EmailTriageItemModel.countDocuments({ emailId })).toBe(0);
  expect(await attempts.get(emailId, 'triage')).toMatchObject({ state: 'erased' });
  expect(removeBriefItems).toHaveBeenCalledTimes(2);
  expect(stages()).toEqual([2000, 1200]);
  expect(await countEvents()).toBe(2);
});
it('retains reported usage on provider failure and acknowledges terminal redelivery without paying again', async () => {
  h.complete.mockImplementationOnce(async (_m, _messages, _options, callback) => {
    await callback([], usage);
    throw new Error('provider failed');
  });
  await run();
  await run();
  expect(stages()).toEqual([2000]);
  expect(await countEvents()).toBe(1);
  expect((await attempts.get(emailId, 'analysis'))?.accounting).toBe('recorded');
  expect(h.logger.warn).toHaveBeenCalledWith('Email analysis ended after a recorded model outcome', { error: 'Error' });
  expect(h.logger.error).not.toHaveBeenCalled();
});
it.each([
  { stage: 'analysis', tokens: 2000, sent: [2000, 2000, 1200], eventsBeforeRetry: 0, name: 'ThrottlingException' },
  { stage: 'triage', tokens: 1200, sent: [2000, 1200, 1200], eventsBeforeRetry: 1, name: 'ThrottlingException' },
  { stage: 'analysis', tokens: 2000, sent: [2000, 2000, 1200], eventsBeforeRetry: 0, name: 'ModelNotReadyException' },
] as const)(
  'redelivers $stage after a confirmed $name without recording it',
  async ({ stage, tokens, sent, eventsBeforeRetry, name }) => {
    const failure = Object.assign(new Error('Provider rejected the request'), {
      name,
      $metadata: { httpStatusCode: 429 },
    });
    const complete = h.complete.getMockImplementation();
    if (!complete) throw new Error('Expected the successful provider fixture');
    let rejected = false;
    h.complete.mockImplementation(async (...args) => {
      if (!rejected && args[2].maxTokens === tokens) {
        expect(args[2].stream).toBe(false);
        rejected = true;
        throw failure;
      }
      return complete(...args);
    });

    await expect(run()).rejects.toBe(failure);
    expect((await attempts.get(emailId, stage))?.state).toBe('registered');
    expect(await countEvents()).toBe(eventsBeforeRetry);

    await run();
    expect(stages()).toEqual(sent);
    expect((await attempts.get(emailId, stage))?.state).toBe('completed');
    expect(await countEvents()).toBe(2);
  }
);

it.each([
  {
    stage: 'analysis',
    tokens: 2000,
    sent: [2000],
    events: 0,
    backend: ModelBackend.Bedrock,
    errorFields: { name: 'ServiceUnavailableException', $metadata: { httpStatusCode: 503 } },
  },
  {
    stage: 'triage',
    tokens: 1200,
    sent: [2000, 1200],
    events: 1,
    backend: ModelBackend.Anthropic,
    errorFields: { status: 529, type: 'overloaded_error' },
  },
] as const)(
  'reports unresolved $stage accounting without replaying or logging the provider payload',
  async ({ stage, tokens, sent, events, backend, errorFields }) => {
    const providerMessage = 'Provider payload must not be logged';
    const failure = Object.assign(new Error(providerMessage), errorFields);
    h.models.mockResolvedValue([{ ...model, backend }]);
    const complete = h.complete.getMockImplementation();
    if (!complete) throw new Error('Expected the successful provider fixture');
    h.complete.mockImplementation(async (...args) => {
      if (args[2].maxTokens === tokens) throw failure;
      return complete(...args);
    });

    await run();
    await run();

    expect(stages()).toEqual(sent);
    expect(await countEvents()).toBe(events);
    expect(await attempts.get(emailId, stage)).toMatchObject({ state: 'completed', accounting: 'unresolved' });
    expect(h.logger.error).toHaveBeenCalledExactlyOnceWith(
      'Email model stage ended with unresolved provider accounting',
      { stage }
    );
    expect(JSON.stringify([h.logger.error.mock.calls, h.logger.warn.mock.calls])).not.toContain(providerMessage);
  }
);

it('blocks late outcome and usage after source email deletion', async () => {
  h.complete.mockImplementationOnce(async (_m, _messages, _options, callback) => {
    await IngestedEmailModel.deleteOne({ _id: emailId });
    await callback([JSON.stringify(analysis)], usage);
  });
  await expect(run()).rejects.toThrow('Email is unavailable');
  await run();
  expect(stages()).toEqual([2000]);
  expect(await countEvents()).toBe(0);
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('erased');
});
it('blocks late outcome and usage after subject erasure without restoring identifiers', async () => {
  h.complete.mockImplementationOnce(async (_m, _messages, _options, callback) => {
    await attempts.eraseSubject(userId);
    await callback([JSON.stringify(analysis)], usage);
  });
  await expect(run()).rejects.toThrow('owner is erased');
  await run();
  expect(stages()).toEqual([2000]);
  expect(await countEvents()).toBe(0);
  expect((await attempts.get(emailId, 'analysis'))?.userId).toBeUndefined();
  expect(await EmailAnalysisResult.countDocuments()).toBe(0);
});
it('defers a new stage when the remaining invocation budget cannot cover provider and persistence', async () => {
  await expect(run(60000)).rejects.toThrow('deferred');
  expect(h.complete).not.toHaveBeenCalled();
  await run();
  expect(stages()).toEqual([2000, 1200]);
  expect(await countEvents()).toBe(2);
});
it.each(['analysis disabled', 'daily cap reached', 'daily cap set to zero'] as const)(
  'does not dispatch registered analysis when redelivered after %s',
  async condition => {
    await expect(run(60000)).rejects.toThrow('deferred');
    expect((await attempts.get(emailId, 'analysis'))?.state).toBe('registered');
    if (condition === 'analysis disabled') {
      settings.EnableEmailAnalysis = false;
    } else if (condition === 'daily cap set to zero') {
      settings.MaxDailyEmailAnalyses = 0;
    } else {
      settings.MaxDailyEmailAnalyses = 1;
      await IngestedEmailModel.collection.insertOne({
        userId,
        ingestedAt: new Date(),
        aiAnalysis: { summary: 'Counts toward the daily limit' },
      });
    }

    await run();

    expect(h.complete).not.toHaveBeenCalled();
    expect((await attempts.get(emailId, 'analysis'))?.state).toBe('registered');
    expect(await countEvents()).toBe(0);
  }
);

it('rechecks fresh analysis policy if a claim is released after the handler reads it', async () => {
  await expect(run(60000)).rejects.toThrow('deferred');
  const registered = await attempts.get(emailId, 'analysis');
  if (!registered) throw new Error('Expected the deferred attempt');
  const token = await attempts.claimDispatch(registered, model);
  if (!token) throw new Error('Expected the test to own the dispatch claim');

  settings.EnableEmailAnalysis = false;
  const get = attempts.get.bind(attempts);
  vi.spyOn(attempts, 'get').mockImplementationOnce(async (...args) => {
    const dispatched = await get(...args);
    expect(dispatched?.state).toBe('dispatched');
    await attempts.releaseUnsentClaim(registered, token);
    return dispatched;
  });

  await run();

  expect(h.complete).not.toHaveBeenCalled();
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('registered');
  expect(await countEvents()).toBe(0);
});

it('projects a saved analysis after new inference has been disabled', async () => {
  const projectionError = new Error('Projection temporarily unavailable');
  vi.spyOn(attempts, 'projectAnalysis').mockRejectedValueOnce(projectionError);
  await expect(run()).rejects.toBe(projectionError);
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('outcome_known');

  settings.EnableEmailAnalysis = false;
  await run();

  expect(stages()).toEqual([2000]);
  expect((await IngestedEmailModel.findById(emailId))?.aiAnalysis?.summary).toBe(analysis.summary);
  expect(await countEvents()).toBe(1);
});

it.each(['EnableEmailAnalysis', 'EnableEmailTriage'] as const)(
  'projects a saved triage result after %s is turned off',
  async setting => {
    const projectionError = new Error('Projection temporarily unavailable');
    vi.spyOn(attempts, 'projectTriage').mockRejectedValueOnce(projectionError);
    await expect(run()).rejects.toBe(projectionError);
    expect(await attempts.get(emailId, 'triage')).toMatchObject({
      state: 'outcome_known',
      accounting: 'recorded',
      projected: false,
    });
    expect(await EmailTriageItemModel.countDocuments({ emailId })).toBe(0);

    settings[setting] = false;
    await run();

    expect(stages()).toEqual([2000, 1200]);
    expect(await countEvents()).toBe(2);
    expect(await EmailTriageItemModel.countDocuments({ emailId })).toBe(1);
    expect((await attempts.get(emailId, 'triage'))?.state).toBe('completed');
  }
);

it('does not introduce new triage spending for an already-analyzed legacy email', async () => {
  await IngestedEmailModel.updateOne({ _id: emailId }, { $set: { aiAnalysis: analysis } }, { runValidators: true });
  await run();
  expect(h.complete).not.toHaveBeenCalled();
  expect(await countEvents()).toBe(0);
});

it('keeps an undispatched stage retryable when model setup consumes the remaining budget', async () => {
  let remaining = 75000;
  h.models.mockImplementationOnce(async () => {
    remaining = 50000;
    return [model];
  });
  await expect(run(() => remaining)).rejects.toThrow('after model setup');
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('registered');
  expect(h.complete).not.toHaveBeenCalled();
  await run();
  expect(stages()).toEqual([2000, 1200]);
});
it('releases a proven unsent owned claim when its transaction consumed provider headroom', async () => {
  let remaining = 120000;
  const claim = attempts.claimDispatch.bind(attempts);
  vi.spyOn(attempts, 'claimDispatch').mockImplementationOnce(async (...args) => {
    const token = await claim(...args);
    remaining = 50000;
    return token;
  });
  await expect(run(() => remaining)).rejects.toThrow('before provider dispatch');
  expect((await attempts.get(emailId, 'analysis'))?.state).toBe('registered');
  expect(h.complete).not.toHaveBeenCalled();
  await run();
  expect(stages()).toEqual([2000, 1200]);
});
