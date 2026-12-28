/**
 * The rejection `kind` each gate throws (the v1 routes map it onto a status in
 * toPublicTranscribeError) and the `mapProviderError` hook, which only the public route passes. The
 * legacy 400 answers are pinned through the SPA routes in pages/api/ai/transcribe/__tests__.
 */
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as requestBudget from '@server/requestBudget/requestBudget.mjs';

const {
  mockSend,
  mockGetOperationsModel,
  mockOpenAI,
  mockAWS,
  mockGetApiKey,
  mockAssertCredits,
  mockHoldCredits,
  mockPresign,
  mockUsageRecord,
  mockBoundedRecord,
  settlementDraw,
  hold,
} = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockGetOperationsModel: vi.fn(),
  mockOpenAI: vi.fn(),
  mockAWS: vi.fn(),
  mockGetApiKey: vi.fn(),
  mockAssertCredits: vi.fn(),
  mockHoldCredits: vi.fn(),
  mockPresign: vi.fn(),
  mockUsageRecord: vi.fn(),
  mockBoundedRecord: vi.fn(),
  settlementDraw: vi.fn(() => 0.5),
  hold: { ownerId: 'u1', ownerType: 'User', settle: vi.fn(), release: vi.fn() },
}));

vi.mock('@bike4mind/common', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/common')>();
  return {
    ...actual,
    usdToCreditsStochastic: (usd: number) => actual.usdToCreditsStochastic(usd, () => settlementDraw()),
  };
});

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = mockSend;
  },
  HeadObjectCommand: class {
    kind = 'head';
  },
  DeleteObjectCommand: class {
    kind = 'delete';
  },
}));
vi.mock('@aws-sdk/s3-presigned-post', () => ({
  createPresignedPost: (...a: unknown[]) => mockPresign(...a),
}));
vi.mock('sst', () => ({ Resource: { appFilesBucket: { name: 'test-bucket' } } }));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: { getOperationsModel: mockGetOperationsModel },
  getEffectiveApiKeyByBackend: mockGetApiKey,
}));
vi.mock('@server/utils/transcriptionCost', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  assertTranscriptionCredits: mockAssertCredits,
  holdTranscriptionCredits: mockHoldCredits,
}));
vi.mock('@bike4mind/database', () => ({
  spendFreezeRepository: { findActiveForSubject: async () => null },
  userRepository: {},
  organizationRepository: {},
  adminSettingsRepository: {},
  creditTransactionRepository: {},
  usageEventRepository: { record: mockUsageRecord },
  recordTranscriptionUsage: mockBoundedRecord,
  // No samples and no settings rows: the spend cap reads defaults and never refuses here.
  newAccountSpendCapAdapters: {
    adminSettings: { findAll: async () => [], findBySettingNames: async () => [] },
    personalSpendSince: async () => [],
  },
}));
vi.mock('@bike4mind/services', async orig => {
  const actual = await orig<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    speechToTextService: {
      ...actual.speechToTextService,
      speechService: class {
        transcribeOpenAIFromS3 = mockOpenAI;
        transcribeAWSFromS3 = mockAWS;
      },
    },
    creditService: { subtractCredits: vi.fn() },
  };
});

const { createTranscribeUpload, transcribeUpload, TranscribeRequestError } = await import('./transcribe');
const { BadRequestError } = await import('@bike4mind/server-utils/utils/errors');
const { speechToTextService } = await import('@bike4mind/services');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const mapped = new Error('mapped');
const run = () =>
  transcribeUpload({
    user: { id: 'u1' },
    fileKey: 'transcribe-uploads/u1/a.mp3',
    receivedAt: new Date(),
    logger,
    mapProviderError: () => mapped,
  });
const deletes = () => mockSend.mock.calls.filter(([cmd]) => cmd.kind === 'delete');

const runtimeMarkers = [
  ['AWS_LAMBDA_FUNCTION_NAME', 'test-function'],
  ['AWS_LAMBDA_RUNTIME_API', 'runtime.invalid:9001'],
  ['AWS_LAMBDA_FUNCTION_VERSION', '$LATEST'],
  ['AWS_LAMBDA_FUNCTION_MEMORY_SIZE', '512'],
  ['LAMBDA_TASK_ROOT', '/test/task'],
  ['LAMBDA_RUNTIME_DIR', '/test/runtime'],
  ['AWS_EXECUTION_ENV', 'AWS_Lambda_nodejs24.x'],
  ['VERCEL', '1'],
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.values(logger).forEach(mock => mock.mockReset());
  for (const [name] of runtimeMarkers) vi.stubEnv(name, undefined);
  vi.stubEnv('B4M_SELF_HOST', 'true');
  vi.stubEnv('NODE_ENV', 'test');
  hold.ownerId = 'u1';
  hold.ownerType = 'User';
  mockBoundedRecord.mockReset().mockResolvedValue({ status: 'recorded' });
  settlementDraw.mockReturnValue(0.5);
  mockUsageRecord.mockResolvedValue(undefined);
  mockOpenAI.mockReset().mockResolvedValue({ text: 'hello' });
  mockAWS.mockReset().mockResolvedValue({ text: 'hello' });
  mockHoldCredits.mockReset();
  hold.settle.mockReset();
  mockSend.mockImplementation(async (cmd: { kind: string }) =>
    cmd.kind === 'head' ? { ContentType: 'audio/mpeg', ContentLength: 1000 } : {}
  );
  mockGetOperationsModel.mockResolvedValue({ speechModelInfo: { backend: 'openai' } });
  mockGetApiKey.mockResolvedValue('sk-test');
  mockAssertCredits.mockResolvedValue(undefined);
  mockHoldCredits.mockResolvedValue(hold);
  hold.settle.mockResolvedValue(0);
  hold.release.mockResolvedValue(undefined);
  mockPresign.mockResolvedValue({ url: 'https://s3.example/upload', fields: {} });
});

const head = (ContentType: string, ContentLength: number) =>
  mockSend.mockImplementation(async (cmd: { kind: string }) =>
    cmd.kind === 'head' ? { ContentType, ContentLength } : {}
  );

describe('transcribeUpload rejection kinds', () => {
  it.each([
    [
      'a HEAD miss',
      'not_found',
      () =>
        mockSend.mockImplementation(async (cmd: { kind: string }) => {
          if (cmd.kind === 'head') throw new Error('NotFound');
          return {};
        }),
    ],
    ['a video upload', 'unsupported_type', () => head('video/mp4', 1000)],
    ['an empty upload', 'size_out_of_range', () => head('audio/mpeg', 0)],
    [
      'an oversized upload',
      'size_out_of_range',
      () => head('audio/mpeg', speechToTextService.MAX_TRANSCRIBE_BYTES + 1),
    ],
    ['no speech model', 'not_configured', () => mockGetOperationsModel.mockResolvedValue({})],
    ['no provider key', 'not_configured', () => mockGetApiKey.mockResolvedValue(undefined)],
    [
      'a balance that cannot pay',
      'insufficient_credits',
      () => mockHoldCredits.mockRejectedValue(new BadRequestError('Insufficient credits')),
    ],
  ])('tags %s as %s', async (_label, kind, arrange) => {
    arrange();
    await expect(run()).rejects.toMatchObject({ kind });
    expect(mockOpenAI).not.toHaveBeenCalled();
  });

  it('tags a key outside the caller prefix as invalid_key', async () => {
    await expect(
      transcribeUpload({ user: { id: 'u1' }, fileKey: 'transcribe-uploads/u2/a.mp3', receivedAt: new Date(), logger })
    ).rejects.toMatchObject({ kind: 'invalid_key' });
  });

  it('refuses a moderated user before any credit, storage or provider work', async () => {
    const { ForbiddenError } = await import('@bike4mind/server-utils/utils/errors');

    await expect(
      transcribeUpload({
        user: { id: 'u1', isModerated: true } as never,
        fileKey: 'transcribe-uploads/u1/a.mp3',
        receivedAt: new Date(),
        logger,
      })
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockAssertCredits).not.toHaveBeenCalled();
    expect(mockHoldCredits).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockOpenAI).not.toHaveBeenCalled();
  });

  it('rethrows a credit pre-flight fault that is not a BadRequestError unchanged', async () => {
    const fault = new Error('db down');
    mockHoldCredits.mockRejectedValue(fault);

    await expect(run()).rejects.toBe(fault);
  });
});

describe('transcribeUpload credit hold', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects an already expired request before reading metadata or taking a hold', async () => {
    const result = transcribeUpload({
      user: { id: 'u1' },
      fileKey: 'transcribe-uploads/u1/a.mp3',
      receivedAt: new Date(Date.now() - 60_000),
      logger,
    });
    await expect(result).rejects.toMatchObject({ statusCode: 504 });
    expect(mockHoldCredits).not.toHaveBeenCalled();
    expect(mockSend.mock.calls.filter(([command]) => command.kind === 'head')).toHaveLength(0);
  });

  it('preserves the deadline error when HEAD is aborted', async () => {
    vi.useFakeTimers();
    mockSend.mockImplementation((command: { kind: string }, options: { abortSignal: AbortSignal }) => {
      if (command.kind !== 'head') return Promise.resolve({});
      return new Promise((_, reject) => {
        options.abortSignal.addEventListener('abort', () => reject(new Error('HEAD aborted')), { once: true });
      });
    });
    const result = run().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await result).toMatchObject({ statusCode: 504 });
    expect(await result).not.toBeInstanceOf(TranscribeRequestError);
    expect(mockHoldCredits).not.toHaveBeenCalled();
    expect(mockOpenAI).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(1);
  });

  it.each(['openai', 'aws'])('aborts %s and refunds before the server deadline, without settling', async backend => {
    vi.useFakeTimers();
    mockGetOperationsModel.mockResolvedValue({ speechModelInfo: { backend } });
    let providerStarted = false;
    const waitForAbort = (...args: unknown[]) => {
      providerStarted = true;
      const { abortSignal } = args.at(-1) as { abortSignal: AbortSignal };
      return new Promise((_, reject) => {
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
      });
    };
    mockOpenAI.mockImplementation(waitForAbort);
    mockAWS.mockImplementation(waitForAbort);

    const result = run().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(providerStarted).toBe(true);
    await vi.advanceTimersByTimeAsync(45_000);

    expect(await result).toMatchObject({ statusCode: 504 });
    expect(hold.release).toHaveBeenCalledTimes(1);
    expect(hold.settle).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(1);
  });

  it('counts auth and setup time against the deadline before taking a hold', async () => {
    vi.useFakeTimers();
    const receivedAt = new Date(Date.now() - 40_000);
    mockGetOperationsModel.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 6_000));
      return { speechModelInfo: { backend: 'aws' } };
    });
    const result = transcribeUpload({
      user: { id: 'u1' },
      fileKey: 'transcribe-uploads/u1/a.mp3',
      receivedAt,
      logger,
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await result).toMatchObject({ statusCode: 504 });
    expect(mockHoldCredits).not.toHaveBeenCalled();
    expect(mockAWS).not.toHaveBeenCalled();
  });

  it('refunds a hold that finishes after the deadline without starting the provider', async () => {
    vi.useFakeTimers();
    mockHoldCredits.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 46_000));
      return hold;
    });
    const result = run().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await result).toMatchObject({ statusCode: 504 });
    expect(hold.release).toHaveBeenCalledTimes(1);
    expect(mockOpenAI).not.toHaveBeenCalled();
  });

  it('settles a completed result even when settlement crosses the provider deadline', async () => {
    vi.useFakeTimers();
    mockOpenAI.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 44_000));
      return { text: 'finished' };
    });
    hold.settle.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 2_000));
      return 0;
    });
    const result = run();
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await result).toEqual({ text: 'finished' });
    expect(hold.settle).toHaveBeenCalledTimes(1);
    expect(hold.release).not.toHaveBeenCalled();
  });

  it('records the authenticating API key on the settled charge', async () => {
    mockOpenAI.mockResolvedValue({ text: 'hello' });

    await transcribeUpload({
      user: { id: 'u1' } as never,
      fileKey: 'transcribe-uploads/u1/a.mp3',
      receivedAt: new Date(),
      logger,
      apiKeyId: 'key-1',
    });

    expect(hold.settle).toHaveBeenCalledWith(expect.any(Number), expect.objectContaining({ apiKeyId: 'key-1' }));
    // The hold checks the spend freeze, so a frozen key must reach it.
    expect(mockHoldCredits).toHaveBeenCalledWith(expect.anything(), expect.any(Number), logger, 'key-1');
  });

  it('holds the size-based cost before the provider runs, then settles that hold', async () => {
    mockOpenAI.mockImplementation(async () => {
      expect(mockHoldCredits).toHaveBeenCalledTimes(1);
      return { text: 'hello' };
    });

    await run();

    const [, heldCredits] = mockHoldCredits.mock.calls[0];
    expect(heldCredits).toBeGreaterThan(0);
    expect(hold.settle).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ type: 'speech_to_text_usage' })
    );
    expect(hold.settle.mock.calls[0][0]).toBeLessThanOrEqual(heldCredits);
    expect(hold.release).not.toHaveBeenCalled();
  });

  it.each([
    [0, 1],
    [0.999, 0],
  ])('settles a fractional cost once and records zero draws (%s -> %s)', async (draw, expected) => {
    settlementDraw.mockReturnValue(draw);
    hold.settle.mockImplementation(async (credits: number) => credits);
    await run();
    expect(hold.settle).toHaveBeenCalledWith(expected, expect.objectContaining({ type: 'speech_to_text_usage' }));
    expect(mockUsageRecord).toHaveBeenCalledWith(
      expect.objectContaining({ creditsCharged: expected, feature: 'transcription' })
    );
  });

  it('releases the hold when the provider fails, and never settles it', async () => {
    mockOpenAI.mockRejectedValue(new Error('provider exploded'));

    await expect(run()).rejects.toBe(mapped);
    expect(hold.release).toHaveBeenCalledTimes(1);
    expect(hold.settle).not.toHaveBeenCalled();
  });
});

describe('createTranscribeUpload', () => {
  it('tags a balance that cannot pay as insufficient_credits before minting', async () => {
    mockAssertCredits.mockRejectedValue(new BadRequestError('Insufficient credits'));

    await expect(
      createTranscribeUpload({ userId: 'u1', mimeType: 'audio/mpeg', fileSize: 1000 })
    ).rejects.toMatchObject({ kind: 'insufficient_credits' });
    expect(mockPresign).not.toHaveBeenCalled();
  });
});

describe('transcribeUpload mapProviderError', () => {
  it('rewraps a provider failure and still deletes the upload', async () => {
    mockOpenAI.mockRejectedValue(new Error('provider exploded'));

    await expect(run()).rejects.toBe(mapped);
    expect(deletes()).toHaveLength(1);
  });

  it('leaves a request rejection from the dispatch alone', async () => {
    mockGetOperationsModel.mockResolvedValue({ speechModelInfo: { backend: 'carrier-pigeon' } });

    await expect(run()).rejects.toBeInstanceOf(TranscribeRequestError);
    expect(deletes()).toHaveLength(1);
  });
});

describe('transcribeUpload provider invalid format', () => {
  const providerError = (status: number, message: string) => Object.assign(new Error(message), { status });
  const failWith = (err: Error) => mockOpenAI.mockRejectedValue(err);

  it('turns a provider 400 invalid format into unsupported_type, warns, releases the hold and deletes', async () => {
    failWith(providerError(400, "400 Invalid file format. Supported formats: ['flac', 'mp3']"));

    await expect(run()).rejects.toMatchObject({
      kind: 'unsupported_type',
      message: expect.stringContaining('mp3, mp4, wav, webm, ogg, flac'),
    });
    expect(hold.release).toHaveBeenCalledTimes(1);
    expect(hold.settle).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('Transcription provider rejected the audio format', expect.anything());
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('answers the same way without a mapProviderError (SPA route)', async () => {
    failWith(providerError(400, '400 Invalid file format.'));

    await expect(
      transcribeUpload({
        user: { id: 'u1' } as never,
        fileKey: 'transcribe-uploads/u1/a.mp3',
        receivedAt: new Date(),
        logger,
      })
    ).rejects.toMatchObject({ kind: 'unsupported_type' });
  });

  it.each([
    ['auth', providerError(401, '401 Incorrect API key')],
    ['rate limit', providerError(429, '429 Rate limit reached')],
    ['server error', providerError(500, '500 Invalid file format')],
    ['an unrelated 400', providerError(400, '400 Unsupported parameter')],
  ])('leaves a provider %s failure to mapProviderError', async (_label, err) => {
    failWith(err);

    await expect(run()).rejects.toBe(mapped);
    expect(hold.release).toHaveBeenCalledTimes(1);
  });
});

const inBudget = (callback: () => Promise<unknown> = run, remaining = 60_000) =>
  requestBudget.withRequestBudget({ getRemainingTimeInMillis: () => remaining }, callback);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('post-settlement recording', () => {
  it.each(['openai', 'aws'])('awaits %s settlement and receipt before input cleanup', async backend => {
    mockGetOperationsModel.mockResolvedValue({ speechModelInfo: { backend } });
    const settlement = deferred<number>();
    const recording = deferred<{ status: string }>();
    hold.settle.mockReturnValue(settlement.promise);
    mockBoundedRecord.mockReturnValue(recording.promise);
    let finished = false;
    const result = inBudget().then(value => {
      finished = true;
      return value;
    });
    await vi.waitFor(() => expect(hold.settle).toHaveBeenCalledTimes(1));
    expect(mockBoundedRecord).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(0);
    settlement.resolve(3);
    await vi.waitFor(() => expect(mockBoundedRecord).toHaveBeenCalledTimes(1));
    expect(finished).toBe(false);
    expect(deletes()).toHaveLength(0);
    recording.resolve({ status: 'recorded' });
    expect(await result).toEqual({ text: 'hello' });
    expect(deletes()).toHaveLength(1);
    expect(hold.release).not.toHaveBeenCalled();
    expect(mockUsageRecord).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'recorded' },
    ...['insufficient_time', 'invalid_usage', 'database_unavailable', 'owner_unavailable'].map(reason => ({
      status: 'skipped',
      reason,
    })),
    { status: 'unknown', reason: 'persistence_failed' },
  ])('preserves paid success for bounded result %j without replay', async outcome => {
    mockBoundedRecord.mockResolvedValue(outcome);
    expect(await inBudget()).toEqual({ text: 'hello' });
    expect(mockOpenAI).toHaveBeenCalledTimes(1);
    expect(hold.settle).toHaveBeenCalledTimes(1);
    expect(hold.release).not.toHaveBeenCalled();
    expect(mockUsageRecord).not.toHaveBeenCalled();
    expect(mockBoundedRecord).toHaveBeenCalledTimes(1);
  });

  it.each(['throw', 'reject'])('contains a recorder %s and compound cleanup/diagnostic failures', async mode => {
    mockBoundedRecord.mockImplementation(() => {
      if (mode === 'throw') throw new Error('receipt failed');
      return Promise.reject(new Error('receipt failed'));
    });
    mockSend.mockImplementation(async (command: { kind: string }) => {
      if (command.kind === 'delete') throw new Error('cleanup failed');
      return { ContentType: 'audio/mpeg', ContentLength: 1000 };
    });
    logger.warn.mockImplementation(() => {
      throw new Error('logger failed');
    });
    expect(await inBudget()).toEqual({ text: 'hello' });
    expect(mockOpenAI).toHaveBeenCalledTimes(1);
    expect(hold.settle).toHaveBeenCalledTimes(1);
    expect(hold.release).not.toHaveBeenCalled();
    expect(mockUsageRecord).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(1);
  });

  it('contains rejected asynchronous diagnostics without awaiting them', async () => {
    mockBoundedRecord.mockResolvedValue({ status: 'unknown', reason: 'persistence_failed' });
    logger.warn.mockRejectedValue(new Error('logger failed'));
    expect(await inBudget()).toEqual({ text: 'hello' });
    await Promise.resolve();
    expect(mockUsageRecord).not.toHaveBeenCalled();
  });

  it('preserves the original provider error when cleanup and diagnostics fail', async () => {
    const providerError = new Error('provider failed');
    mockOpenAI.mockRejectedValue(providerError);
    mockSend.mockImplementation(async (command: { kind: string }) => {
      if (command.kind === 'delete') throw new Error('cleanup failed');
      return { ContentType: 'audio/mpeg', ContentLength: 1000 };
    });
    logger.warn.mockImplementation(() => {
      throw new Error('logger failed');
    });
    await expect(
      inBudget(() =>
        transcribeUpload({
          user: { id: 'u1' } as never,
          fileKey: 'transcribe-uploads/u1/a.mp3',
          receivedAt: new Date(),
          logger,
        })
      )
    ).rejects.toBe(providerError);
    expect(hold.release).toHaveBeenCalledTimes(1);
    expect(hold.settle).not.toHaveBeenCalled();
    expect(mockBoundedRecord).not.toHaveBeenCalled();
  });

  it('does not record when settlement unexpectedly rejects', async () => {
    const failure = new Error('settlement failed');
    hold.settle.mockRejectedValue(failure);
    await expect(inBudget()).rejects.toBe(failure);
    expect(mockBoundedRecord).not.toHaveBeenCalled();
    expect(mockUsageRecord).not.toHaveBeenCalled();
    expect(hold.release).not.toHaveBeenCalled();
  });

  it.each([0, 7])('preserves settled facts and omissions for a %s credit charge', async credits => {
    hold.ownerId = 'settled-organization';
    hold.ownerType = 'Organization';
    hold.settle.mockResolvedValue(credits);
    await inBudget(() =>
      transcribeUpload({
        user: { id: 'u1', organizationId: 'different-organization' } as never,
        fileKey: 'transcribe-uploads/u1/a.mp3',
        receivedAt: new Date(),
        logger,
        apiKeyId: 'key-1',
      })
    );
    const { event, remainingTimeInMillis } = mockBoundedRecord.mock.calls[0][0];
    expect(event).toEqual({
      requestId: expect.any(String),
      sessionId: expect.any(String),
      userId: 'u1',
      ownerId: 'settled-organization',
      ownerType: 'Organization',
      feature: 'transcription',
      provider: 'openai',
      model: 'openai',
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      units: expect.any(Number),
      costUsd: expect.any(Number),
      creditsCharged: credits,
      status: 'ok',
    });
    expect(event.requestId).toBe(event.sessionId);
    expect(remainingTimeInMillis).toBe(requestBudget.getRemainingRequestTimeMs);
    expect(hold.settle).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({ apiKeyId: 'key-1', sessionId: event.sessionId })
    );
    expect(mockHoldCredits).toHaveBeenCalledWith(expect.anything(), expect.any(Number), logger, 'key-1');
    expect(mockUsageRecord).not.toHaveBeenCalled();
  });

  it('consumes setup, provider and settlement time from the real monotonic request budget', async () => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    mockSend.mockImplementation(async (command: { kind: string }) => {
      if (command.kind === 'head') {
        now += 500;
        return { ContentType: 'audio/mpeg', ContentLength: 1000 };
      }
      return {};
    });
    mockOpenAI.mockImplementation(async () => {
      now += 3000;
      return { text: 'hello' };
    });
    hold.settle.mockImplementation(async () => {
      now += 1000;
      return 2;
    });
    mockBoundedRecord.mockImplementation(async ({ remainingTimeInMillis }) => {
      expect(remainingTimeInMillis()).toBe(7500);
      return { status: 'recorded' };
    });
    await inBudget(run, 12_000);
  });

  it('does not turn provider deadline expiration during receipt recording into a refund', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    mockOpenAI.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 44_000));
      now = 44_000;
      return { text: 'finished' };
    });
    hold.settle.mockResolvedValue(2);
    mockBoundedRecord.mockImplementation(async ({ remainingTimeInMillis }) => {
      expect(remainingTimeInMillis()).toBe(16_000);
      await new Promise(resolve => setTimeout(resolve, 2000));
      now = 46_000;
      expect(remainingTimeInMillis()).toBe(14_000);
      expect(mockOpenAI.mock.calls[0].at(-1).abortSignal.aborted).toBe(true);
      return { status: 'recorded' };
    });
    const result = inBudget();
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await result).toEqual({ text: 'finished' });
    expect(hold.settle).toHaveBeenCalledTimes(1);
    expect(hold.release).not.toHaveBeenCalled();
    expect(mockUsageRecord).not.toHaveBeenCalled();
  });

  it('preserves settled success if the budget getter itself throws', async () => {
    vi.spyOn(requestBudget, 'getRemainingRequestTimeMs').mockImplementation(() => {
      throw new Error('unavailable');
    });
    expect(await run()).toEqual({ text: 'hello' });
    expect(mockBoundedRecord).not.toHaveBeenCalled();
    expect(mockUsageRecord).not.toHaveBeenCalled();
  });
});

describe('recording host compatibility', () => {
  it.each(['self-host', 'development'])('retains one non-awaited legacy attempt for explicit %s', async mode => {
    if (mode === 'development') {
      vi.stubEnv('B4M_SELF_HOST', undefined);
      vi.stubEnv('NODE_ENV', 'development');
    }
    const pending = deferred<void>();
    mockUsageRecord.mockReturnValue(pending.promise);
    expect(await run()).toEqual({ text: 'hello' });
    expect(mockUsageRecord).toHaveBeenCalledTimes(1);
    expect(mockBoundedRecord).not.toHaveBeenCalled();
    pending.resolve();
  });

  it.each(['throw', 'reject'])('contains legacy %s and failing diagnostics', async mode => {
    mockUsageRecord.mockImplementation(() => {
      if (mode === 'throw') throw new Error('write failed');
      return Promise.reject(new Error('write failed'));
    });
    logger.warn.mockImplementation(() => {
      throw new Error('logger failed');
    });
    expect(await run()).toEqual({ text: 'hello' });
    await Promise.resolve();
    expect(mockUsageRecord).toHaveBeenCalledTimes(1);
    expect(mockBoundedRecord).not.toHaveBeenCalled();
  });

  it.each(['production', 'test'])('does not infer unsupported hosting from unclassified %s', async mode => {
    vi.stubEnv('B4M_SELF_HOST', undefined);
    vi.stubEnv('NODE_ENV', mode);
    mockBoundedRecord.mockResolvedValue({ status: 'skipped', reason: 'insufficient_time' });
    expect(await run()).toEqual({ text: 'hello' });
    expect(mockBoundedRecord).toHaveBeenCalledTimes(1);
    expect(mockUsageRecord).not.toHaveBeenCalled();
  });

  const captures = [
    ['zero', () => 0],
    ['negative', () => -1],
    ['not-a-number', () => NaN],
    [
      'throwing',
      () => {
        throw new Error('missing context');
      },
    ],
  ] as const;
  describe.each(runtimeMarkers)('%s overrides explicit self-host compatibility', (name, value) => {
    it.each(captures)('never falls back after %s invocation capture', async (_label, getRemainingTimeInMillis) => {
      vi.stubEnv(name, value);
      mockBoundedRecord.mockImplementation(async ({ remainingTimeInMillis }) => {
        expect(remainingTimeInMillis()).toBeUndefined();
        return { status: 'skipped', reason: 'insufficient_time' };
      });
      expect(await requestBudget.withRequestBudget({ getRemainingTimeInMillis }, run)).toEqual({ text: 'hello' });
      expect(mockBoundedRecord).toHaveBeenCalledTimes(1);
      expect(mockUsageRecord).not.toHaveBeenCalled();
    });
  });

  it.each([0, 3999])('does not switch to legacy when defined remaining time is %sms', async remaining => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    mockOpenAI.mockImplementation(async () => {
      now = 5000 - remaining;
      return { text: 'hello' };
    });
    mockBoundedRecord.mockImplementation(async ({ remainingTimeInMillis }) => {
      expect(remainingTimeInMillis()).toBe(remaining);
      return { status: 'skipped', reason: 'insufficient_time' };
    });
    expect(await inBudget(run, 5000)).toEqual({ text: 'hello' });
    expect(mockUsageRecord).not.toHaveBeenCalled();
  });

  it('does not treat ordinary AWS region configuration as serverless proof', async () => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    vi.stubEnv('AWS_EXECUTION_ENV', 'custom-runtime');
    expect(await run()).toEqual({ text: 'hello' });
    expect(mockUsageRecord).toHaveBeenCalledTimes(1);
    expect(mockBoundedRecord).not.toHaveBeenCalled();
  });
});
