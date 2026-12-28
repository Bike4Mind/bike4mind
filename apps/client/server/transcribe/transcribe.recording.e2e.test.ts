import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { CreditHolderType, type IUserDocument } from '@bike4mind/common';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { User } from '../../../../packages/database/src/models/auth/UserModel';
import { Organization } from '../../../../packages/database/src/models/infra/admin/OrganizationModel';
import { UsageEvent } from '../../../../packages/database/src/models/billing/UsageEventModel';
import { CreditLot } from '../../../../packages/database/src/models/billing/CreditLotModel';
import { CreditTransaction } from '../../../../packages/database/src/models/billing/CreditTransactionModel';
import { withRequestBudget } from '../requestBudget/requestBudget.mjs';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  model: vi.fn(),
  key: vi.fn(),
  provider: vi.fn(),
  assertCredits: vi.fn(),
  holdCredits: vi.fn(),
  legacyRecord: vi.fn(),
  settle: vi.fn(),
  release: vi.fn(),
}));

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = mocks.send;
  },
  HeadObjectCommand: class {
    kind = 'head';
  },
  DeleteObjectCommand: class {
    kind = 'delete';
  },
}));
vi.mock('@aws-sdk/s3-presigned-post', () => ({ createPresignedPost: vi.fn() }));
vi.mock('sst', () => ({ Resource: { appFilesBucket: { name: 'test-bucket' } } }));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: { getOperationsModel: mocks.model },
  getEffectiveApiKeyByBackend: mocks.key,
}));
vi.mock('@server/utils/transcriptionCost', async original => ({
  ...(await original<Record<string, unknown>>()),
  assertTranscriptionCredits: mocks.assertCredits,
  holdTranscriptionCredits: mocks.holdCredits,
}));
vi.mock('@bike4mind/database', async () => {
  const { recordTranscriptionUsage } = await import('../../../../packages/database/src/utils/recordTranscriptionUsage');
  return {
    recordTranscriptionUsage,
    spendFreezeRepository: { findActiveForSubject: async () => null },
    userRepository: {},
    organizationRepository: {},
    adminSettingsRepository: {},
    creditTransactionRepository: {},
    usageEventRepository: { record: mocks.legacyRecord },
    newAccountSpendCapAdapters: {
      adminSettings: { findAll: async () => [], findBySettingNames: async () => [] },
      personalSpendSince: async () => [],
    },
  };
});
vi.mock('@bike4mind/services', async original => {
  const actual = await original<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    speechToTextService: {
      ...actual.speechToTextService,
      speechService: class {
        transcribeOpenAIFromS3 = mocks.provider;
        transcribeAWSFromS3 = mocks.provider;
      },
    },
    creditService: { subtractCredits: vi.fn() },
  };
});

const { transcribeUpload } = await import('./transcribe');
const { estimateTranscriptionCost, transcriptionUsdPerMinute } = await import('../utils/transcriptionCost');
let mongo: MongoMemoryReplSet;
let userId: string;
let ownerId: string;
let ownerType: CreditHolderType.User | CreditHolderType.Organization;
let cleanup: (() => Promise<void>) | undefined;
const transcript = { text: 'local transcript' };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const deleted = () => mocks.send.mock.calls.filter(([command]) => command.kind === 'delete');
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(release => {
    resolve = release;
  });
  return { promise, resolve };
};
const transcribe = () =>
  transcribeUpload({
    user: { id: userId, organizationId: new mongoose.Types.ObjectId().toHexString() } as IUserDocument,
    fileKey: `transcribe-uploads/${userId}/audio.mp3`,
    receivedAt: new Date(),
    logger,
    apiKeyId: 'test-api-key',
  });
const run = (remaining = 20_000) => withRequestBudget({ getRemainingTimeInMillis: () => remaining }, transcribe);

beforeAll(async () => {
  mongo = await createMongoReplSet();
  await mongoose.connect(mongo.getUri('transcription_recording_wiring'), { autoIndex: false });
  expect(mongoose.connection.host).toBe('127.0.0.1');
  expect(mongoose.connection.port).not.toBe(27017);
  expect(mongoose.connection.name).toBe('transcription_recording_wiring');
  console.info('Isolated native Mongo fixture', { port: mongoose.connection.port, database: mongoose.connection.name });
  await settleAutoIndexBuilds(mongoose);
  await UsageEvent.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'test-transcription');
  await Promise.all([
    User.deleteMany({}),
    Organization.deleteMany({}),
    UsageEvent.deleteMany({}),
    CreditLot.deleteMany({}),
    CreditTransaction.deleteMany({}),
  ]);
  userId = new mongoose.Types.ObjectId().toHexString();
  ownerId = userId;
  ownerType = CreditHolderType.User;
  await User.collection.insertOne({ _id: new mongoose.Types.ObjectId(userId), currentCredits: 8 });
  cleanup = undefined;
  mocks.send.mockImplementation(async (command: { kind: string }) => {
    if (command.kind === 'head') return { ContentType: 'audio/mpeg', ContentLength: 1000 };
    await cleanup?.();
    return {};
  });
  mocks.model.mockResolvedValue({ speechModelInfo: { backend: 'openai' } });
  mocks.key.mockResolvedValue('test-provider-key');
  mocks.provider.mockResolvedValue(transcript);
  mocks.assertCredits.mockResolvedValue(undefined);
  mocks.legacyRecord.mockResolvedValue(undefined);
  mocks.settle.mockResolvedValue(2);
  mocks.release.mockResolvedValue(undefined);
  mocks.holdCredits.mockImplementation(async () => ({
    ownerId,
    ownerType,
    settle: mocks.settle,
    release: mocks.release,
  }));
});

const assertOnePaidAttempt = () => {
  expect(mocks.provider).toHaveBeenCalledTimes(1);
  expect(mocks.holdCredits).toHaveBeenCalledTimes(1);
  expect(mocks.settle).toHaveBeenCalledTimes(1);
  expect(mocks.release).not.toHaveBeenCalled();
  expect(mocks.legacyRecord).not.toHaveBeenCalled();
};

describe('post-settlement transcription recording with native Mongo', () => {
  it.each([
    ['openai', CreditHolderType.User],
    ['aws', CreditHolderType.Organization],
  ] as const)('persists the settled %s receipt and funding before cleanup for %s', async (backend, payerType) => {
    ownerType = payerType;
    if (ownerType === CreditHolderType.Organization) {
      ownerId = new mongoose.Types.ObjectId().toHexString();
      await Organization.collection.insertOne({ _id: new mongoose.Types.ObjectId(ownerId), currentCredits: 8 });
    }
    await CreditLot.collection.insertMany([
      {
        ownerId,
        ownerType,
        amount: 1,
        consumedAssigned: 0,
        source: 'pack',
        fundingSource: 'purchased',
        expiresAt: new Date('2039-01-01'),
      },
      {
        ownerId,
        ownerType,
        amount: 9,
        consumedAssigned: 0,
        source: 'grant',
        fundingSource: 'granted',
        expiresAt: new Date('2040-01-01'),
      },
    ]);
    const userBefore = await User.collection.findOne({}, { projection: { __v: 0 } });
    const ownerBefore = await Organization.collection.findOne({}, { projection: { __v: 0 } });
    const lotsBefore = await CreditLot.collection.find().toArray();
    mocks.model.mockResolvedValue({ speechModelInfo: { backend } });
    let receiptsAtCleanup: number | undefined;
    cleanup = async () => {
      receiptsAtCleanup = await UsageEvent.countDocuments();
    };
    expect(await run()).toEqual(transcript);
    expect(receiptsAtCleanup).toBe(1);
    const row = (await UsageEvent.findOne().lean())!;
    const cost = estimateTranscriptionCost(1000, transcriptionUsdPerMinute(backend));
    expect(row).toMatchObject({
      userId,
      ownerId,
      ownerType,
      feature: 'transcription',
      provider: backend,
      model: backend,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      units: cost.durationMinutes,
      costUsd: cost.costUsd,
      creditsCharged: 2,
      status: 'ok',
      fundingBreakdown: { purchased: 1, granted: 1, subscription: 0, unknown: 0 },
    });
    expect(row.requestId).toBe(row.sessionId);
    for (const field of ['apiKeyId', 'source', 'amount', 'writtenOffCredits']) expect(row).not.toHaveProperty(field);
    expect(mocks.holdCredits).toHaveBeenCalledWith(
      expect.objectContaining({ id: userId }),
      expect.any(Number),
      logger,
      'test-api-key'
    );
    expect(mocks.settle).toHaveBeenCalledWith(expect.any(Number), {
      type: 'speech_to_text_usage',
      model: backend,
      sessionId: row.sessionId,
      apiKeyId: 'test-api-key',
    });
    expect((await User.findById(userId).lean())!.currentCredits).toBe(8);
    if (ownerType === CreditHolderType.Organization)
      expect((await Organization.findById(ownerId).lean())!.currentCredits).toBe(8);
    expect(await User.collection.findOne({}, { projection: { __v: 0 } })).toEqual(userBefore);
    expect(await Organization.collection.findOne({}, { projection: { __v: 0 } })).toEqual(ownerBefore);
    expect(await CreditLot.collection.find().toArray()).toEqual(lotsBefore);
    expect(await CreditTransaction.countDocuments()).toBe(0);
    expect(deleted()).toHaveLength(1);
    assertOnePaidAttempt();
  });

  it.each([0, 3999])('returns the transcript without a legacy replay for real captured budget %s', async remaining => {
    expect(await run(remaining)).toEqual(transcript);
    expect(await UsageEvent.countDocuments()).toBe(0);
    assertOnePaidAttempt();
  });

  it('uses the request budget consumed by inference instead of starting a fresh recording budget', async () => {
    mocks.provider.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 1100));
      return transcript;
    });
    expect(await run(5000)).toEqual(transcript);
    expect(await UsageEvent.countDocuments()).toBe(0);
    assertOnePaidAttempt();
  });

  it('skips recording with a missing Lambda budget without a legacy replay', async () => {
    expect(await transcribe()).toEqual(transcript);
    expect(await UsageEvent.countDocuments()).toBe(0);
    expect(deleted()).toHaveLength(1);
    assertOnePaidAttempt();
  });

  it.each(['commit', 'cleanup'] as const)(
    'returns while native %s acknowledgement is still pending without replay',
    async phase => {
      const entered = deferred();
      const gate = deferred();
      const client = mongoose.connection.getClient();
      const originalStart = client.startSession.bind(client);
      let commits = 0;
      vi.spyOn(client, 'startSession').mockImplementation((...args) => {
        const session = originalStart(...args);
        if (!session.explicit) return session;
        const commit = session.commitTransaction.bind(session);
        const end = session.endSession.bind(session);
        session.commitTransaction = async () => {
          commits++;
          await commit();
          if (phase === 'commit') {
            entered.resolve();
            await gate.promise;
          }
        };
        session.endSession = async (...options) => {
          if (phase === 'cleanup') {
            entered.resolve();
            await gate.promise;
          }
          return end(...options);
        };
        return session;
      });
      const started = performance.now();
      const response = run();
      try {
        await Promise.race([
          entered.promise,
          response.then(() => {
            throw new Error('Native acknowledgement stage was not reached');
          }),
        ]);
        expect(deleted()).toHaveLength(0);
        expect(await response).toEqual(transcript);
        expect(performance.now() - started).toBeLessThan(4000);
        expect(await UsageEvent.countDocuments()).toBe(1);
        expect(commits).toBe(1);
        expect(deleted()).toHaveLength(1);
        assertOnePaidAttempt();
      } finally {
        gate.resolve();
        await response;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      expect(await UsageEvent.countDocuments()).toBe(1);
      expect(commits).toBe(1);
    }
  );

  it('never commits an inserted receipt when its acknowledgement arrives after expiry', async () => {
    const inserted = deferred();
    const gate = deferred();
    const originalInsert = mongoose.mongo.Collection.prototype.insertOne;
    vi.spyOn(mongoose.mongo.Collection.prototype, 'insertOne').mockImplementation(async function (
      this: InstanceType<typeof mongoose.mongo.Collection>,
      ...args
    ) {
      const result = await originalInsert.apply(this, args);
      if (this.collectionName === UsageEvent.collection.name) {
        inserted.resolve();
        await gate.promise;
      }
      return result;
    });
    const client = mongoose.connection.getClient();
    const originalStart = client.startSession.bind(client);
    let commits = 0;
    vi.spyOn(client, 'startSession').mockImplementation((...args) => {
      const session = originalStart(...args);
      if (!session.explicit) return session;
      const commit = session.commitTransaction.bind(session);
      session.commitTransaction = async () => {
        commits++;
        await commit();
      };
      return session;
    });
    const response = run();
    try {
      await Promise.race([
        inserted.promise,
        response.then(() => {
          throw new Error('Native insert stage was not reached');
        }),
      ]);
      expect(await response).toEqual(transcript);
      expect(commits).toBe(0);
      expect(await UsageEvent.countDocuments()).toBe(0);
      assertOnePaidAttempt();
    } finally {
      gate.resolve();
      await response;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    expect(commits).toBe(0);
    expect(await UsageEvent.countDocuments()).toBe(0);
  });
});
