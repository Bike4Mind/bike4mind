import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { Context, SQSEvent } from 'aws-lambda';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import type { CompletionInfo } from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import {
  AdminSettings,
  PlatformAttempt,
  UsageEvent,
  SecopsTriageExecutionModel,
  SecopsTriageRunModel,
  secopsTriageRunRepository,
} from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

const h = vi.hoisted(() => ({
  modelId: 'claude-sonnet-5',
  listIssues: vi.fn(),
  createIssue: vi.fn(),
  addIssueComment: vi.fn(),
  closeIssue: vi.fn(),
  reopenIssue: vi.fn(),
  complete: vi.fn(),
  sendSlack: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (callback: (...arguments_: unknown[]) => unknown) => callback,
}));
vi.mock('@bike4mind/server-utils/services/githubService', () => ({
  GitHubService: {
    forSystem: async () => ({
      listIssues: h.listIssues,
      createIssue: h.createIssue,
      addIssueComment: h.addIssueComment,
      closeIssue: h.closeIssue,
      reopenIssue: h.reopenIssue,
    }),
  },
}));
vi.mock('@bike4mind/server-utils/security/secopsTriageRepoCheck', () => ({
  checkSecopsTriageRepo: async () => ({ ok: true }),
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({ emitMetric: vi.fn() }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: async () => ({}),
}));
vi.mock('@bike4mind/services', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services')>()),
  apiKeyService: {
    getEffectiveLLMApiKeys: async () => ({ anthropic: 'fake-anthropic-key' }),
    sharedAdminKeyProviders: () => undefined,
    userKeyProviders: () => new Set<never>(),
  },
}));
vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  resolveDeprecatedModelId: (id: string) => id,
  getAvailableModels: async () => [
    {
      id: h.modelId,
      name: 'Test model',
      type: 'text',
      backend: 'anthropic',
      contextWindow: 100000,
      max_tokens: 2000,
      pricing: { 100000: { input: 1e-6, output: 2e-6 } },
    },
  ],
  getLlmByModel: () => ({
    complete: async (...arguments_: unknown[]) => {
      await h.complete();
      const callback = arguments_[3] as (texts: string[], info: CompletionInfo) => Promise<void>;
      await callback(
        [JSON.stringify({ whatThisMeans: 'Test finding', howToFix: 'Test repair', assessment: 'Test assessment' })],
        { inputTokens: 10, outputTokens: 2 }
      );
    },
  }),
}));
vi.mock('@bike4mind/slack', () => ({
  SlackClient: class {
    sendMessage = h.sendSlack;
  },
}));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));

import { handler } from './secopsTriageWorker';
import { createSecopsTriageAccounting } from '../services/secopsTriageAccounting';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const event = {
  Records: [
    {
      messageId: 'same-message',
      eventSourceARN: 'test-queue',
      body: JSON.stringify({
        stage: 'test',
        scanSource: 'web-owasp',
        findings: [{ id: 'finding-a', title: 'Finding A', severity: 'high', instances: [] }],
      }),
    },
  ],
} as unknown as SQSEvent;
const context = { getRemainingTimeInMillis: () => 180000 } as Context;
const logger = new Logger({ metadata: {} });
const receive = () =>
  (handler as unknown as (event: SQSEvent, context: Context, logger: Logger) => Promise<void>)(event, context, logger);
const executionId = createSecopsTriageAccounting(event.Records[0], Date.now() + 180000, 'test').attribution.executionId;

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    AdminSettings.init(),
    PlatformAttempt.init(),
    UsageEvent.init(),
    SecopsTriageExecutionModel.init(),
    SecopsTriageRunModel.init(),
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  for (const mock of [
    h.listIssues,
    h.createIssue,
    h.addIssueComment,
    h.closeIssue,
    h.reopenIssue,
    h.complete,
    h.sendSlack,
  ])
    mock.mockReset();
  h.listIssues.mockResolvedValue([]);
  h.createIssue.mockResolvedValue({ number: 1, html_url: 'https://github.com/test-org/test-repo/issues/1' });
  h.complete.mockResolvedValue(undefined);
  await Promise.all([
    AdminSettings.collection.deleteMany({}),
    PlatformAttempt.collection.deleteMany({}),
    UsageEvent.collection.deleteMany({}),
    SecopsTriageExecutionModel.collection.deleteMany({}),
    SecopsTriageRunModel.collection.deleteMany({}),
  ]);
  await AdminSettings.create({
    settingName: 'secopsTriageConfig',
    settingValue: {
      enabled: true,
      githubRepo: 'test-org/test-repo',
      severityThreshold: 'high',
      severityToPriority: { critical: 'P0', high: 'P1' },
      maxIssuesPerScan: 20,
      llmEnrichment: true,
      modelId: h.modelId,
      dryRun: false,
    },
  });
});

describe('SecOps read preflight with real execution and accounting persistence', () => {
  it.each(['first page', 'later page'])(
    'retries the same message after a %s read failure without leaving a claim',
    async page => {
      if (page === 'later page')
        h.listIssues.mockResolvedValueOnce([{ number: 2, title: 'Unrelated issue', body: '', state: 'open' }]);
      h.listIssues.mockRejectedValueOnce(new Error('temporary issue-list failure'));
      await expect(receive()).rejects.toThrow('temporary issue-list failure');
      expect(await secopsTriageRunRepository.executionStatus(executionId)).toBeNull();
      expect(await SecopsTriageExecutionModel.countDocuments()).toBe(0);
      expect(await PlatformAttempt.countDocuments()).toBe(0);
      expect(await UsageEvent.countDocuments()).toBe(0);
      for (const effect of [h.complete, h.createIssue, h.addIssueComment, h.closeIssue, h.reopenIssue, h.sendSlack])
        expect(effect).not.toHaveBeenCalled();

      await expect(receive()).resolves.toBeUndefined();
      expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('completed');
      expect(h.createIssue).toHaveBeenCalledOnce();
      expect(h.complete).toHaveBeenCalledTimes(2);
      expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(2);
      expect(await UsageEvent.countDocuments()).toBe(2);
      expect(h.listIssues.mock.calls.map(([, options]) => options.page)).toEqual(
        page === 'first page' ? [1, 1] : [1, 2, 1]
      );
      await expect(receive()).resolves.toBeUndefined();
      expect(h.createIssue).toHaveBeenCalledOnce();
      expect(h.complete).toHaveBeenCalledTimes(2);
    }
  );

  it('allows only one independently prepared delivery to claim and execute the same message', async () => {
    let releaseReads: (() => void) | undefined;
    const readsReady = new Promise<void>(resolve => {
      releaseReads = resolve;
    });
    let readers = 0;
    h.listIssues.mockImplementation(async () => {
      readers += 1;
      if (readers === 2) releaseReads?.();
      await readsReady;
      return [];
    });
    const results = await Promise.allSettled([receive(), receive()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(await SecopsTriageExecutionModel.countDocuments()).toBe(1);
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('completed');
    expect(h.createIssue).toHaveBeenCalledOnce();
    expect(h.complete).toHaveBeenCalledTimes(2);
  });

  it('retries a transient business write failure with no repeated paid inference', async () => {
    h.createIssue.mockRejectedValueOnce(new Error('temporary write failure'));
    await expect(receive()).rejects.toThrow('temporary write failure');
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('retryable');
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
    await expect(receive()).resolves.toBeUndefined();
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('completed');
    expect(h.createIssue).toHaveBeenCalledTimes(2);
    expect(h.complete).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('refetches a successfully created issue after its response is lost', async () => {
    h.createIssue.mockImplementationOnce(async (_repo, issue) => {
      h.listIssues.mockResolvedValue([{ ...issue, number: 1, state: 'open', labels: [] }]);
      throw new Error('write response lost');
    });
    await expect(receive()).rejects.toThrow('write response lost');
    await expect(receive()).resolves.toBeUndefined();
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('completed');
    expect(h.createIssue).toHaveBeenCalledOnce();
    expect(h.addIssueComment).toHaveBeenCalledOnce();
    expect(h.complete).toHaveBeenCalledOnce();
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('recovers a completion persistence failure without repeating paid calls', async () => {
    vi.spyOn(secopsTriageRunRepository, 'completeExecution').mockRejectedValueOnce(
      new Error('temporary database failure')
    );
    await expect(receive()).rejects.toMatchObject({ reason: 'execution_completion_failed' });
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('retryable');
    const paidCalls = h.complete.mock.calls.length;
    const receipts = await UsageEvent.countDocuments();
    await expect(receive()).resolves.toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(paidCalls);
    expect(await UsageEvent.countDocuments()).toBe(receipts);
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('completed');
  });
  it('resumes a hard-timeout lease with recorded accounting and no paid resend', async () => {
    await receive();
    const paidCalls = h.complete.mock.calls.length;
    const receipts = await UsageEvent.countDocuments();
    await SecopsTriageExecutionModel.updateOne(
      { _id: executionId },
      { $set: { completed: false, leaseExpiresAt: new Date(Date.now() - 1) } }
    );
    await expect(receive()).resolves.toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(paidCalls);
    expect(await UsageEvent.countDocuments()).toBe(receipts);
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('completed');
  });

  it.each(['dispatched', 'unresolved'])('keeps an expired execution fenced with %s accounting', async state => {
    await receive();
    await SecopsTriageExecutionModel.updateOne(
      { _id: executionId },
      { $set: { completed: false, leaseExpiresAt: new Date(Date.now() - 1) } }
    );
    const attempt = await PlatformAttempt.findOne();
    await PlatformAttempt.collection.updateOne({ _id: attempt!._id }, { $set: { state }, $unset: { usage: '' } });
    const paidCalls = h.complete.mock.calls.length;
    const writes = h.createIssue.mock.calls.length;
    await expect(receive()).rejects.toMatchObject({ reason: 'recovery_pending' });
    expect(h.complete).toHaveBeenCalledTimes(paidCalls);
    expect(h.createIssue).toHaveBeenCalledTimes(writes);
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('expired');
  });

  it('resumes expired no-send registrations without converting them to uncertain spend', async () => {
    await receive();
    await SecopsTriageExecutionModel.updateOne(
      { _id: executionId },
      { $set: { completed: false, leaseExpiresAt: new Date(Date.now() - 1) } }
    );
    const attempt = await PlatformAttempt.findOne();
    await PlatformAttempt.collection.updateOne(
      { _id: attempt!._id },
      {
        $set: { state: 'registered', leaseExpiresAt: new Date(Date.now() - 1) },
        $unset: { usage: '', dispatchedAt: '' },
      }
    );
    const paidCalls = h.complete.mock.calls.length;
    await expect(receive()).resolves.toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(paidCalls);
    expect(await PlatformAttempt.countDocuments({ state: 'registered' })).toBe(1);
    expect(await PlatformAttempt.countDocuments({ state: 'unresolved' })).toBe(0);
  });
  it('settles known usage alongside expired no-send registrations before retry', async () => {
    await receive();
    await SecopsTriageExecutionModel.updateOne(
      { _id: executionId },
      { $set: { completed: false, leaseExpiresAt: new Date(Date.now() - 1) } }
    );
    const attempts = await PlatformAttempt.find().sort({ providerCallId: 1 });
    await PlatformAttempt.collection.updateOne({ _id: attempts[0]._id }, { $set: { state: 'usage_known' } });
    await UsageEvent.collection.deleteMany({ providerCallId: attempts[0].providerCallId });
    await PlatformAttempt.collection.updateOne(
      { _id: attempts[1]._id },
      {
        $set: { state: 'registered', leaseExpiresAt: new Date(Date.now() - 1) },
        $unset: { usage: '', dispatchedAt: '' },
      }
    );
    await UsageEvent.collection.deleteMany({ providerCallId: attempts[1].providerCallId });
    const paidCalls = h.complete.mock.calls.length;
    await expect(receive()).resolves.toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(paidCalls);
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
    expect(await PlatformAttempt.countDocuments({ state: 'registered' })).toBe(1);
    expect(await UsageEvent.countDocuments()).toBe(1);
  });

  it('acknowledges a lost completion response without reopening or repeating the execution', async () => {
    const complete = secopsTriageRunRepository.completeExecution.bind(secopsTriageRunRepository);
    vi.spyOn(secopsTriageRunRepository, 'completeExecution').mockImplementationOnce(async (...args) => {
      await complete(...args);
      throw new Error('completion response lost');
    });
    await expect(receive()).rejects.toMatchObject({ reason: 'execution_completion_failed' });
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('completed');
    const paidCalls = h.complete.mock.calls.length;
    const writes = h.createIssue.mock.calls.length;
    await expect(receive()).resolves.toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(paidCalls);
    expect(h.createIssue).toHaveBeenCalledTimes(writes);
  });
  it.each(['dispatched', 'unresolved'])('settles known usage but fences a mixed %s expired execution', async state => {
    await receive();
    await SecopsTriageExecutionModel.updateOne(
      { _id: executionId },
      { $set: { completed: false, leaseExpiresAt: new Date(Date.now() - 1) } }
    );
    const attempts = await PlatformAttempt.find().sort({ providerCallId: 1 });
    await PlatformAttempt.collection.updateOne({ _id: attempts[0]._id }, { $set: { state: 'usage_known' } });
    await UsageEvent.collection.deleteMany({ providerCallId: attempts[0].providerCallId });
    await PlatformAttempt.collection.updateOne({ _id: attempts[1]._id }, { $set: { state }, $unset: { usage: '' } });
    await UsageEvent.collection.deleteMany({ providerCallId: attempts[1].providerCallId });
    const paidCalls = h.complete.mock.calls.length;
    const writes = h.createIssue.mock.calls.length;
    await expect(receive()).rejects.toMatchObject({ reason: 'recovery_pending' });
    expect(h.complete).toHaveBeenCalledTimes(paidCalls);
    expect(h.createIssue).toHaveBeenCalledTimes(writes);
    expect(await PlatformAttempt.countDocuments({ state: 'recorded' })).toBe(1);
    expect(await UsageEvent.countDocuments()).toBe(1);
    expect(await secopsTriageRunRepository.executionStatus(executionId)).toBe('expired');
  });
});
