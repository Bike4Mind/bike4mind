// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { withRequestBudget } from '@server/requestBudget/requestBudget.mjs';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  model: vi.fn(),
  key: vi.fn(),
  openai: vi.fn(),
  aws: vi.fn(),
  hold: vi.fn(),
  settle: vi.fn(),
  release: vi.fn(),
  bounded: vi.fn(),
  legacy: vi.fn(),
}));

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: () => ({ post: (handler: unknown) => handler }),
}));
vi.mock('@server/middlewares/perUserRateLimit', () => ({ perUserRateLimit: () => vi.fn() }));
vi.mock('sst', () => ({ Resource: { appFilesBucket: { name: 'test-bucket' } } }));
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
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: { getOperationsModel: mocks.model },
  getEffectiveApiKeyByBackend: mocks.key,
}));
vi.mock('@server/utils/transcriptionCost', async original => ({
  ...(await original<Record<string, unknown>>()),
  assertTranscriptionCredits: vi.fn(),
  holdTranscriptionCredits: mocks.hold,
}));
vi.mock('@bike4mind/database', () => ({
  userRepository: {},
  organizationRepository: {},
  adminSettingsRepository: {},
  creditTransactionRepository: {},
  spendFreezeRepository: { findActiveForSubject: async () => null },
  usageEventRepository: { record: mocks.legacy },
  recordTranscriptionUsage: mocks.bounded,
  newAccountSpendCapAdapters: {
    adminSettings: { findAll: async () => [], findBySettingNames: async () => [] },
    personalSpendSince: async () => [],
  },
}));
vi.mock('@bike4mind/services', async original => {
  const actual = await original<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    speechToTextService: {
      ...actual.speechToTextService,
      speechService: class {
        transcribeOpenAIFromS3 = mocks.openai;
        transcribeAWSFromS3 = mocks.aws;
      },
    },
  };
});

import handler from '../index';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const request = (headers: Record<string, string> = {}) => {
  const { req, res } = createMocks({ method: 'POST', headers, body: { file_key: 'transcribe-uploads/u1/a.mp3' } });
  Object.assign(req, {
    user: { id: 'u1', organizationId: 'later-membership' },
    validated: { file_key: 'transcribe-uploads/u1/a.mp3' },
    receivedAt: new Date(),
    apiKeyInfo: { keyId: 'request-key' },
    logger,
  });
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};
const inBudget = <T>(run: () => Promise<T>) => withRequestBudget({ getRemainingTimeInMillis: () => 60_000 }, run);
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  Object.values(mocks).forEach(mock => mock.mockReset());
  Object.values(logger).forEach(mock => mock.mockReset());
  vi.stubEnv('B4M_SELF_HOST', 'true');
  for (const name of [
    'AWS_LAMBDA_FUNCTION_NAME',
    'AWS_LAMBDA_RUNTIME_API',
    'AWS_LAMBDA_FUNCTION_VERSION',
    'AWS_LAMBDA_FUNCTION_MEMORY_SIZE',
    'LAMBDA_TASK_ROOT',
    'LAMBDA_RUNTIME_DIR',
    'AWS_EXECUTION_ENV',
    'VERCEL',
  ])
    vi.stubEnv(name, undefined);
  mocks.send.mockImplementation(async (command: { kind: string }) =>
    command.kind === 'head' ? { ContentType: 'audio/mpeg', ContentLength: 2 * 1024 * 1024 } : {}
  );
  mocks.model.mockResolvedValue({ speechModelInfo: { backend: 'openai' } });
  mocks.key.mockResolvedValue('test-key');
  mocks.openai.mockResolvedValue({ text: 'public transcript', providerMetric: 7 });
  mocks.aws.mockResolvedValue({ text: 'public transcript', providerMetric: 7 });
  mocks.hold.mockResolvedValue({
    ownerId: 'settled-owner',
    ownerType: 'Organization',
    settle: mocks.settle,
    release: mocks.release,
  });
  mocks.settle.mockResolvedValue(3);
  mocks.release.mockResolvedValue(undefined);
  mocks.bounded.mockResolvedValue({ status: 'recorded' });
  mocks.legacy.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('public transcription post-settlement flow', () => {
  it.each(['openai', 'aws'])(
    'waits for %s settlement and recording, then returns only the public text',
    async backend => {
      mocks.model.mockResolvedValue({ speechModelInfo: { backend } });
      const settlement = deferred<number>();
      const receipt = deferred<{ status: string }>();
      mocks.settle.mockReturnValue(settlement.promise);
      mocks.bounded.mockReturnValue(receipt.promise);
      const response = await inBudget(async () => {
        const { res, promise } = request();
        await vi.waitFor(() => expect(mocks.settle).toHaveBeenCalledTimes(1));
        expect(mocks.bounded).not.toHaveBeenCalled();
        settlement.resolve(3);
        await vi.waitFor(() => expect(mocks.bounded).toHaveBeenCalledTimes(1));
        expect(res._isEndCalled()).toBe(false);
        expect(mocks.send.mock.calls.filter(([command]) => command.kind === 'delete')).toHaveLength(0);
        receipt.resolve({ status: 'recorded' });
        await promise;
        return res;
      });
      expect(response._getJSONData()).toEqual({ text: 'public transcript' });
      expect(mocks.bounded.mock.calls[0][0].event).toMatchObject({
        ownerId: 'settled-owner',
        ownerType: 'Organization',
        creditsCharged: 3,
        provider: backend,
        model: backend,
      });
      expect(mocks.bounded.mock.calls[0][0].event).not.toHaveProperty('apiKeyId');
      expect(mocks.settle).toHaveBeenCalledWith(
        expect.any(Number),
        expect.objectContaining({ apiKeyId: 'request-key' })
      );
      expect(mocks.legacy).not.toHaveBeenCalled();
      expect(mocks.release).not.toHaveBeenCalled();
      expect(mocks.openai.mock.calls.length + mocks.aws.mock.calls.length).toBe(1);
    }
  );

  describe.each(['openai', 'aws'])('%s failures after settlement', backend => {
    it.each([
      ['unknown', () => ({ status: 'unknown', reason: 'persistence_failed' })],
      ['skipped', () => ({ status: 'skipped', reason: 'insufficient_time' })],
      ['rejected', () => Promise.reject(new Error('receipt failed'))],
      [
        'thrown',
        () => {
          throw new Error('receipt failed');
        },
      ],
    ])('returns the public success after %s recording without replay', async (_outcome, record) => {
      mocks.model.mockResolvedValue({ speechModelInfo: { backend } });
      mocks.bounded.mockImplementation(record);
      logger.warn.mockImplementation(() => {
        throw new Error('logger failed');
      });
      mocks.send.mockImplementation(async (command: { kind: string }) => {
        if (command.kind === 'delete') throw new Error('delete failed');
        return { ContentType: 'audio/mpeg', ContentLength: 1000 };
      });
      const res = await inBudget(async () => {
        const { res, promise } = request();
        await promise;
        return res;
      });
      expect(res._getJSONData()).toEqual({ text: 'public transcript' });
      expect(mocks.settle).toHaveBeenCalledTimes(1);
      expect(mocks.release).not.toHaveBeenCalled();
      expect(mocks.legacy).not.toHaveBeenCalled();
      expect(mocks.bounded).toHaveBeenCalledTimes(1);
      expect(mocks.openai.mock.calls.length + mocks.aws.mock.calls.length).toBe(1);
    });
  });

  it('does not accept a caller header as a trusted request budget', async () => {
    vi.stubEnv('B4M_SELF_HOST', undefined);
    vi.stubEnv('NODE_ENV', 'production');
    const { res, promise } = request({ 'x-remaining-time-in-millis': '60000', 'x-request-deadline': '9999999999999' });
    await promise;
    expect(res._getJSONData()).toEqual({ text: 'public transcript' });
    expect(mocks.bounded).toHaveBeenCalledTimes(1);
    expect(mocks.bounded.mock.calls[0][0].remainingTimeInMillis()).toBeUndefined();
    expect(mocks.legacy).not.toHaveBeenCalled();
  });

  it('preserves the public provider-failure mapping and creates no receipt', async () => {
    mocks.openai.mockRejectedValue(new Error('provider failed'));
    await expect(
      inBudget(async () => {
        await request().promise;
      })
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.bounded).not.toHaveBeenCalled();
    expect(mocks.legacy).not.toHaveBeenCalled();
  });

  it('retains the public input error mapping before a provider call', async () => {
    mocks.send.mockResolvedValue({ ContentType: 'video/mp4', ContentLength: 1000 });
    await expect(
      inBudget(async () => {
        await request().promise;
      })
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(mocks.openai).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.bounded).not.toHaveBeenCalled();
  });
});
