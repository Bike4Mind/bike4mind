import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditHolderType, insufficientCreditsError, usdToCredits, type VideoInput } from '@bike4mind/common';
import { BflVideoProvider, createVideoProviderRegistry, TestVideoProvider } from '@bike4mind/utils/videoProviders';
import { Logger } from '@bike4mind/observability';
import { createInMemoryGenerationJobRepository } from '../generationJobs/__test__/inMemoryGenerationJobRepository';
import { createFakeRunBudget } from '../generationJobs/__test__/fakeRunBudget';
import { GenerationJobEngine } from '../generationJobs/engine';
import type { CreditHold, CreditHoldAdapters } from '../creditService/creditHold';
import { EXPIRED_KEY_SENTINEL } from '../modelDiscoveryService/credentials';
import { createVideoJob } from './createVideoJob';
import { createVideoJobHandler } from './videoJobHandler';
import type { CreateVideoJobDeps, VideoJobDeps } from './types';

vi.mock('../creditService/creditHold', () => ({
  holdCredits: vi.fn(),
  releaseCreditHold: vi.fn(async () => undefined),
  settleCreditHold: vi.fn(async (_hold: unknown, charged: number) => charged),
}));
import { holdCredits, releaseCreditHold } from '../creditService/creditHold';

const fakeHold = (params: { userId: string; requiredCredits: number }): CreditHold => ({
  ownerId: params.userId,
  ownerType: CreditHolderType.User,
  userId: params.userId,
  organizationId: null,
  reservedCredits: params.requiredCredits,
  balanceAfterHold: 1000,
});

const validRequest = {
  model: 'test-video',
  mode: 'text_to_video',
  prompt: 'a cat',
  durationSeconds: 4,
  aspectRatio: '16:9',
  resolution: '720p',
};

// creditHold is module-mocked, so the adapters are never touched.
const unusedCredits = {
  spendFreezes: { findActiveForSubject: vi.fn(async () => null) },
} as unknown as CreditHoldAdapters;

const makeDeps = (overrides: Partial<CreateVideoJobDeps> = {}) => {
  const repository = createInMemoryGenerationJobRepository();
  const deps: CreateVideoJobDeps = {
    assertModelAdmission: vi.fn(async () => {}),
    repository,
    providers: createVideoProviderRegistry([new TestVideoProvider()]),
    getSettings: async () => ({ enforceCredits: true, videoGeneration: undefined }),
    resolveApiKey: async () => 'key',
    loadInputImage: async () => ({ bytes: Buffer.from('img'), mimeType: 'image/png' }),
    saveToFiles: vi.fn(),
    saveToGeneratedBucket: vi.fn(),
    credits: unusedCredits,
    enqueue: vi.fn(async () => undefined),
    recordUsage: vi.fn(async () => undefined),
    now: () => new Date('2026-10-06T00:00:00Z'),
    logger: new Logger({ metadata: { test: 'createVideoJob' } }),
    engine: { failBeforeStart: (jobId, error) => engine.failBeforeStart(jobId, error) },
    ...overrides,
  };
  const engine = new GenerationJobEngine({
    repository,
    handlers: [createVideoJobHandler(deps)],
    enqueue: deps.enqueue,
    notify: async () => undefined,
    now: deps.now,
    logger: deps.logger,
    leaseMs: 330_000,
  });
  return { deps, repository };
};

const user = { id: 'u1', organizationId: null };

describe('createVideoJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(holdCredits).mockImplementation(async params => fakeHold(params));
  });

  it('runs the caller spend check on the estimate and holds nothing when it refuses', async () => {
    const { deps, repository } = makeDeps();
    const request = validRequest;
    const allowed = vi.fn(async () => undefined);
    await expect(
      createVideoJob({ user, request, source: 'agent', checkPaidSpend: allowed }, deps)
    ).resolves.toMatchObject({ ok: true });
    const held = vi.mocked(holdCredits).mock.calls[0][0].requiredCredits;
    expect(allowed).toHaveBeenCalledExactlyOnceWith(held);

    vi.mocked(holdCredits).mockClear();
    const refuse = vi.fn().mockRejectedValue(insufficientCreditsError('Over the daily limit'));
    await expect(createVideoJob({ user, request, source: 'agent', checkPaidSpend: refuse }, deps)).resolves.toEqual({
      ok: false,
      status: 402,
      code: 'insufficient_credits',
      message: 'Over the daily limit',
    });
    expect(holdCredits).not.toHaveBeenCalled();
    expect(repository.jobs.size).toBe(1);
  });

  it('refuses a paid-only model before holding credits or enqueuing work', async () => {
    const { deps } = makeDeps();
    const refusal = new Error('paid plan required');
    vi.mocked(deps.assertModelAdmission).mockRejectedValue(refusal);
    await expect(
      createVideoJob({ user: { ...user, adminRoleWithheld: true }, request: validRequest, source: 'api' }, deps)
    ).rejects.toBe(refusal);
    expect(deps.assertModelAdmission).toHaveBeenCalledWith(user.id, 'test-video', true, null, undefined, false);
    expect(holdCredits).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a free account over its daily limit before holding credits, only while credits are enforced', async () => {
    const refusal = { message: 'limit reached', retryAfterSeconds: 60 };
    const checkDailySpendCap = vi.fn(async () => refusal);
    const { deps } = makeDeps({ checkDailySpendCap });
    expect(await createVideoJob({ user, request: validRequest, source: 'api' }, deps)).toEqual({
      ok: false,
      status: 429,
      code: 'daily_limit_reached',
      ...refusal,
    });
    expect(checkDailySpendCap).toHaveBeenCalledWith({ userId: user.id, billingOrganizationId: user.organizationId });
    expect(holdCredits).not.toHaveBeenCalled();

    const { deps: free } = makeDeps({
      checkDailySpendCap,
      getSettings: async () => ({ enforceCredits: false, videoGeneration: undefined }),
    });
    expect(await createVideoJob({ user, request: validRequest, source: 'api' }, free)).toMatchObject({ ok: true });
    expect(checkDailySpendCap).toHaveBeenCalledTimes(1);
  });

  it('holds credits, creates a pending job and enqueues it immediately', async () => {
    const { deps } = makeDeps();
    const result = await createVideoJob({ user, request: validRequest, source: 'studio' }, deps);
    expect(result).toMatchObject({
      ok: true,
      created: true,
      job: { state: 'pending', creditHold: { reservedCredits: expect.any(Number) } },
    });
    expect(deps.enqueue).toHaveBeenCalledWith(expect.any(String), 0);
  });

  it.each([
    { extra: { draft: true }, code: 'unsupported_draft', field: 'draft' },
    { extra: { keyframes: [{ fileId: 'f1', timeSeconds: 0 }] }, code: 'unsupported_keyframes', field: 'keyframes' },
  ])('returns a field-specific 422 for $field before holding credits', async ({ extra, code, field }) => {
    const { deps } = makeDeps();
    expect(await createVideoJob({ user, request: { ...validRequest, ...extra }, source: 'api' }, deps)).toMatchObject({
      ok: false,
      status: 422,
      code,
      message: expect.stringContaining(field),
    });
    expect(holdCredits).not.toHaveBeenCalled();
  });

  it('checks every keyframe owner and holds the draft rate on the persisted request', async () => {
    const loadInputImage = vi.fn<VideoJobDeps['loadInputImage']>(async () => ({
      bytes: Buffer.from('img'),
      mimeType: 'image/png',
    }));
    const provider = new BflVideoProvider();
    const submit = vi
      .spyOn(provider, 'submit')
      .mockResolvedValue({ provider: 'bfl', data: { requestId: 'synthetic' } });
    const { deps } = makeDeps({ providers: createVideoProviderRegistry([provider]), loadInputImage });
    const request = {
      ...validRequest,
      model: 'flux-3-video',
      mode: 'image_to_video',
      durationSeconds: 5,
      draft: true,
      keyframes: [
        { fileId: 'f1', timeSeconds: 0 },
        { fileId: 'f2', timeSeconds: 5 },
      ],
    };
    const created = await createVideoJob({ user, request, source: 'api' }, deps);
    expect(created).toMatchObject({ ok: true, job: { payload: { request } } });
    expect(loadInputImage).toHaveBeenNthCalledWith(1, user.id, { kind: 'file', id: 'f1' });
    expect(loadInputImage).toHaveBeenNthCalledWith(2, user.id, { kind: 'file', id: 'f2' });
    expect(holdCredits).toHaveBeenCalledWith(
      expect.objectContaining({ requiredCredits: usdToCredits(0.3) }),
      expect.anything()
    );
    if (!created.ok) throw new Error('Expected a created job');
    expect(
      await createVideoJobHandler(deps).submit(created.job, { signal: new AbortController().signal })
    ).toMatchObject({ next: 'running' });
    expect(submit).toHaveBeenCalledWith(
      request,
      {
        images: [
          { role: 'reference', bytes: Buffer.from('img'), mimeType: 'image/png' },
          { role: 'reference', bytes: Buffer.from('img'), mimeType: 'image/png' },
        ],
      },
      expect.anything()
    );
    loadInputImage.mockResolvedValue(null);
    vi.mocked(holdCredits).mockClear();
    expect(await createVideoJob({ user, request, source: 'api' }, deps)).toMatchObject({
      ok: false,
      status: 404,
      code: 'input_image_not_found',
    });
    expect(holdCredits).not.toHaveBeenCalled();
  });

  it('persists the delivery target on the job', async () => {
    const { deps } = makeDeps();
    const delivery = { kind: 'slack' as const, workspaceId: 'w1', channelId: 'C1', threadTs: '1700000000.000100' };
    const result = await createVideoJob({ user, request: validRequest, source: 'agent', delivery }, deps);
    expect(result).toMatchObject({ ok: true, job: { delivery } });
  });

  it('persists the authenticating API key on the job for its settlement row', async () => {
    const { deps } = makeDeps();
    const result = await createVideoJob({ user, request: validRequest, source: 'api', apiKeyId: 'key-1' }, deps);
    expect(result).toMatchObject({ ok: true, job: { apiKeyId: 'key-1' } });
    expect(vi.mocked(deps.assertModelAdmission).mock.lastCall?.[5]).toBe(true);
  });

  it('leaves delivery unset when none is given', async () => {
    const { deps } = makeDeps();
    const result = await createVideoJob({ user, request: validRequest, source: 'studio' }, deps);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.job.delivery).toBeUndefined();
  });

  it('invalid request holds no credits', async () => {
    const { deps } = makeDeps();
    const result = await createVideoJob(
      { user, request: { ...validRequest, durationSeconds: 12 }, source: 'api' },
      deps
    );
    expect(result).toMatchObject({ ok: false, status: 422, code: 'unsupported_duration' });
    expect(holdCredits).not.toHaveBeenCalled();
  });

  it('rejects malformed input with invalid_request', async () => {
    const result = await createVideoJob({ user, request: { model: 'nope' }, source: 'api' }, makeDeps().deps);
    expect(result).toMatchObject({ ok: false, status: 400, code: 'invalid_request' });
  });

  it('rejects a disabled model', async () => {
    const { deps } = makeDeps({
      getSettings: async () => ({ enforceCredits: true, videoGeneration: { enabledModels: { 'test-video': false } } }),
    });
    expect(await createVideoJob({ user, request: validRequest, source: 'api' }, deps)).toMatchObject({
      ok: false,
      status: 403,
      code: 'model_disabled',
    });
  });

  it('rejects a retired model with a 422 naming its replacement, even when an admin re-enabled it', async () => {
    const model = 'veo-3.1-fast-generate-preview';
    const { deps, repository } = makeDeps({
      getSettings: async () => ({ enforceCredits: true, videoGeneration: { enabledModels: { [model]: true } } }),
    });
    const result = await createVideoJob({ user, request: { ...validRequest, model }, source: 'api' }, deps);
    expect(result).toMatchObject({ ok: false, status: 422, code: 'model_unavailable' });
    expect(!result.ok && result.message).toMatch(/retired.*use gemini-omni-1\.1-flash/);
    expect(holdCredits).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(repository.jobs.size).toBe(0);
  });

  it('reports a retired model as 422 even when plan admission would refuse', async () => {
    const { deps } = makeDeps();
    vi.mocked(deps.assertModelAdmission).mockRejectedValue(new Error('paid plan required'));
    const result = await createVideoJob(
      { user, request: { ...validRequest, model: 'veo-3.1-fast-generate-preview' }, source: 'api' },
      deps
    );
    expect(result).toMatchObject({ ok: false, status: 422, code: 'model_unavailable' });
    expect(deps.assertModelAdmission).not.toHaveBeenCalled();
  });

  it('rejects a model whose provider is not registered', async () => {
    const { deps } = makeDeps({ providers: createVideoProviderRegistry([]) });
    expect(await createVideoJob({ user, request: validRequest, source: 'api' }, deps)).toMatchObject({
      ok: false,
      status: 422,
      code: 'model_unavailable',
    });
  });

  it.each([null, EXPIRED_KEY_SENTINEL])(
    'rejects a provider whose key resolves to %j as model_unavailable, holding nothing',
    async apiKey => {
      const { deps } = makeDeps({ resolveApiKey: async () => apiKey });
      expect(await createVideoJob({ user, request: validRequest, source: 'api' }, deps)).toMatchObject({
        ok: false,
        status: 422,
        code: 'model_unavailable',
      });
      expect(holdCredits).not.toHaveBeenCalled();
    }
  );

  it('reports an admin-disabled model as model_disabled even when no key is configured', async () => {
    const { deps } = makeDeps({
      resolveApiKey: async () => null,
      getSettings: async () => ({ enforceCredits: true, videoGeneration: { enabledModels: { 'test-video': false } } }),
    });
    expect(await createVideoJob({ user, request: validRequest, source: 'api' }, deps)).toMatchObject({
      ok: false,
      code: 'model_disabled',
    });
  });

  it("rejects image_to_video when the input image is not the user's", async () => {
    const { deps } = makeDeps({ loadInputImage: async () => null });
    const result = await createVideoJob(
      { user, request: { ...validRequest, mode: 'image_to_video', inputImageFileId: 'f9' }, source: 'api' },
      deps
    );
    expect(result).toMatchObject({ ok: false, status: 404, code: 'input_image_not_found' });
    expect(holdCredits).not.toHaveBeenCalled();
  });

  it('passes a generated image key to loadInputImage as a generated ref', async () => {
    const loadInputImage = vi.fn<VideoJobDeps['loadInputImage']>(async () => ({
      bytes: Buffer.from('img'),
      mimeType: 'image/png',
    }));
    const { deps } = makeDeps({ loadInputImage });
    const key = '86cdc650-43d2-416e-aca6-23ff4fe23081.png';
    const request = { ...validRequest, mode: 'image_to_video', inputGeneratedImageKey: key };
    const result = await createVideoJob({ user, request, source: 'agent' }, deps);
    expect(result).toMatchObject({ ok: true, job: { payload: { request: { inputGeneratedImageKey: key } } } });
    expect(loadInputImage).toHaveBeenCalledWith(user.id, { kind: 'generated', key });
  });

  it('passes a file id to loadInputImage as a file ref', async () => {
    const loadInputImage = vi.fn<VideoJobDeps['loadInputImage']>(async () => ({
      bytes: Buffer.from('img'),
      mimeType: 'image/png',
    }));
    const { deps } = makeDeps({ loadInputImage });
    await createVideoJob(
      { user, request: { ...validRequest, mode: 'image_to_video', inputImageFileId: 'f1' }, source: 'api' },
      deps
    );
    expect(loadInputImage).toHaveBeenCalledWith(user.id, { kind: 'file', id: 'f1' });
  });

  it('returns 404 input_image_not_found for a generated key the user cannot use', async () => {
    const { deps } = makeDeps({ loadInputImage: async () => null });
    const result = await createVideoJob(
      {
        user,
        request: { ...validRequest, mode: 'image_to_video', inputGeneratedImageKey: 'foreign.png' },
        source: 'agent',
      },
      deps
    );
    expect(result).toMatchObject({ ok: false, status: 404, code: 'input_image_not_found' });
    expect(holdCredits).not.toHaveBeenCalled();
  });

  it('rejects both a file id and a generated key before loading either', async () => {
    const loadInputImage = vi.fn<VideoJobDeps['loadInputImage']>();
    const { deps } = makeDeps({ loadInputImage });
    const result = await createVideoJob(
      {
        user,
        request: { ...validRequest, mode: 'image_to_video', inputImageFileId: 'f1', inputGeneratedImageKey: 'k.png' },
        source: 'agent',
      },
      deps
    );
    expect(result).toMatchObject({ ok: false, status: 422, code: 'unexpected_input_image' });
    expect(loadInputImage).not.toHaveBeenCalled();
  });

  it('checks every role-tagged input and names the role that is missing', async () => {
    const loadInputImage = vi
      .fn<VideoJobDeps['loadInputImage']>()
      .mockResolvedValueOnce({ bytes: Buffer.from('img'), mimeType: 'image/png' })
      .mockResolvedValue(null);
    const { deps } = makeDeps({ loadInputImage });
    const inputs: VideoInput[] = [
      { role: 'first_frame', fileId: 'f1' },
      { role: 'last_frame', fileId: 'f2' },
    ];
    const result = await createVideoJob(
      { user, request: { ...validRequest, mode: 'image_to_video', inputs }, source: 'api' },
      deps
    );
    expect(result).toEqual({
      ok: false,
      status: 404,
      code: 'input_image_not_found',
      message: 'Input image not found (last_frame)',
    });
    expect(loadInputImage).toHaveBeenNthCalledWith(2, user.id, { kind: 'file', id: 'f2' });
    expect(holdCredits).not.toHaveBeenCalled();
  });

  it('stores role-tagged inputs on the job as sent', async () => {
    const { deps } = makeDeps();
    const inputs: VideoInput[] = [{ role: 'first_frame', fileId: 'f1' }];
    const result = await createVideoJob(
      { user, request: { ...validRequest, mode: 'image_to_video', inputs }, source: 'api' },
      deps
    );
    expect(result).toMatchObject({ ok: true, job: { payload: { request: { inputs } } } });
  });

  it('maps insufficient credits to 402', async () => {
    vi.mocked(holdCredits).mockRejectedValueOnce(insufficientCreditsError('You do not have enough credits'));
    expect(await createVideoJob({ user, request: validRequest, source: 'api' }, makeDeps().deps)).toMatchObject({
      ok: false,
      status: 402,
      code: 'insufficient_credits',
      message: 'You do not have enough credits',
    });
  });

  it('rethrows a hold failure that is not insufficient credits', async () => {
    vi.mocked(holdCredits).mockRejectedValueOnce(new Error('db down'));
    await expect(createVideoJob({ user, request: validRequest, source: 'api' }, makeDeps().deps)).rejects.toThrow(
      'db down'
    );
  });

  it('skips the hold when credits are not enforced', async () => {
    const { deps } = makeDeps({ getSettings: async () => ({ enforceCredits: false, videoGeneration: undefined }) });
    const result = await createVideoJob({ user, request: validRequest, source: 'api' }, deps);
    expect(result).toMatchObject({ ok: true, job: { creditHold: null } });
    expect(holdCredits).not.toHaveBeenCalled();
  });

  it('bills an organization member against the organization', async () => {
    const { deps } = makeDeps();
    const result = await createVideoJob(
      { user: { id: 'u1', organizationId: 'org1' }, request: validRequest, source: 'api' },
      deps
    );
    expect(deps.assertModelAdmission).toHaveBeenCalledWith(
      'u1',
      expect.any(String),
      undefined,
      'org1',
      undefined,
      false
    );
    expect(result).toMatchObject({ ok: true, job: { ownerType: CreditHolderType.Organization, ownerId: 'org1' } });
    expect(holdCredits).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', organizationId: 'org1', featureLabel: 'video generation' }),
      deps.credits
    );
  });

  it('returns the existing job for a repeated idempotency key with the same request', async () => {
    const { deps } = makeDeps();
    const first = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    const second = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    expect(second).toMatchObject({ ok: true, created: false });
    if (!first.ok || !second.ok) throw new Error('expected both calls to succeed');
    expect(second.job.id).toBe(first.job.id);
    expect(holdCredits).toHaveBeenCalledTimes(1);
  });

  it('replays a stored request that differs only by an undefined field, as after a Mongo round trip', async () => {
    const { deps, repository } = makeDeps();
    const first = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    if (!first.ok) throw new Error('expected the first call to succeed');
    const stored = repository.jobs.get(first.job.id)!;
    stored.payload.request = { ...stored.payload.request, audio: undefined };
    const second = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    expect(second).toMatchObject({ ok: true, created: false, job: { id: first.job.id } });
  });

  it('replays a repeated idempotency key even after the provider key was removed', async () => {
    let key: string | null = 'key';
    const { deps } = makeDeps({ resolveApiKey: async () => key });
    const first = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    if (!first.ok) throw new Error('expected the first call to succeed');
    key = null;
    const second = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    expect(second).toMatchObject({ ok: true, created: false, job: { id: first.job.id } });
    expect(holdCredits).toHaveBeenCalledTimes(1);
  });

  it('rejects a reused idempotency key with a different request', async () => {
    const { deps } = makeDeps();
    await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    const second = await createVideoJob(
      { user, request: { ...validRequest, prompt: 'a dog' }, source: 'api', idempotencyKey: 'k1' },
      deps
    );
    expect(second).toMatchObject({ ok: false, status: 422, code: 'idempotency_key_reused' });
  });

  it.each([false, true])('preserves retired-job idempotency when the body changes: %s', async changedBody => {
    const { deps, repository } = makeDeps();
    const first = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    if (!first.ok) throw new Error('expected the first call to succeed');
    const stored = repository.jobs.get(first.job.id)!;
    // Represent a job persisted before the provider retired the model.
    stored.payload.request = { ...stored.payload.request, model: 'veo-3.1-fast-generate-preview' };
    const result = await createVideoJob(
      {
        user,
        request: { ...stored.payload.request, ...(changedBody && { prompt: 'a dog' }) },
        source: 'api',
        idempotencyKey: 'k1',
      },
      deps
    );
    expect(result).toMatchObject(
      changedBody
        ? { ok: false, status: 422, code: 'idempotency_key_reused' }
        : { ok: true, created: false, job: { id: first.job.id } }
    );
    expect(holdCredits).toHaveBeenCalledTimes(1);
    expect(deps.enqueue).toHaveBeenCalledTimes(1);

    const otherOwner = await createVideoJob(
      { user: { ...user, id: 'u2' }, request: stored.payload.request, source: 'api', idempotencyKey: 'k1' },
      deps
    );
    expect(otherOwner).toMatchObject({ ok: false, status: 422, code: 'model_unavailable' });
    expect(repository.jobs.size).toBe(1);
    expect(holdCredits).toHaveBeenCalledTimes(1);
  });

  it('answers a lost idempotency race as a replay of the winner and releases its own hold', async () => {
    const { deps, repository } = makeDeps();
    const winner = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    // The pre-check misses (the winner had not committed yet), then the unique index rejects the insert.
    vi.spyOn(repository, 'findByIdempotencyKey').mockResolvedValueOnce(null);
    vi.spyOn(repository, 'createJob').mockRejectedValueOnce(Object.assign(new Error('E11000'), { code: 11000 }));
    const loser = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1' }, deps);
    if (!winner.ok) throw new Error('expected the winner to succeed');
    expect(loser).toMatchObject({ ok: true, created: false, job: { id: winner.job.id } });
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  describe('an ambiguous create failure', () => {
    // No idempotency key: the caller-generated job id alone resolves the outcome.
    const keyless = { user, request: validRequest, source: 'api' as const };

    it('passes a caller-generated ObjectId to createJob', async () => {
      const { deps, repository } = makeDeps();
      const create = vi.spyOn(repository, 'createJob');
      const result = await createVideoJob(keyless, deps);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: expect.stringMatching(/^[0-9a-f]{24}$/) }));
      if (!result.ok) throw new Error('expected creation to succeed');
      expect(result.job.id).toBe(create.mock.calls[0][0].id);
    });

    const insertThenThrow = (repository: ReturnType<typeof makeDeps>['repository'], error: Error) => {
      const realCreate = repository.createJob.bind(repository);
      return vi.spyOn(repository, 'createJob').mockImplementationOnce(async jobInput => {
        await realCreate(jobInput);
        throw error;
      });
    };

    it('succeeds when the insert landed before the error: the job owns the hold and is enqueued', async () => {
      const { deps, repository } = makeDeps();
      insertThenThrow(repository, new Error('ack lost'));
      const result = await createVideoJob(keyless, deps);
      const [stored] = [...repository.jobs.values()];
      expect(result).toMatchObject({ ok: true, created: true, job: { id: stored.id, state: 'pending' } });
      expect(deps.enqueue).toHaveBeenCalledWith(stored.id, 0);
      expect(releaseCreditHold).not.toHaveBeenCalled();
    });

    it('takes the enqueue-failure path when a landed job then cannot be queued', async () => {
      const { deps, repository } = makeDeps({
        enqueue: vi.fn(async () => {
          throw new Error('SQS down');
        }),
      });
      insertThenThrow(repository, new Error('ack lost'));
      await expect(createVideoJob(keyless, deps)).rejects.toThrow('SQS down');
      const [stored] = [...repository.jobs.values()];
      expect(stored).toMatchObject({ state: 'failed', error: { code: 'enqueue_failed' } });
      expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    });

    it('treats a duplicate-key error raised by its own landed insert as success, not a lost race', async () => {
      const { deps, repository } = makeDeps();
      insertThenThrow(repository, Object.assign(new Error('E11000 on retry'), { code: 11000 }));
      const result = await createVideoJob({ ...keyless, idempotencyKey: 'k1' }, deps);
      const [stored] = [...repository.jobs.values()];
      expect(result).toMatchObject({ ok: true, created: true, job: { id: stored.id } });
      expect(deps.enqueue).toHaveBeenCalledWith(stored.id, 0);
      expect(releaseCreditHold).not.toHaveBeenCalled();
    });

    it('resolves a duplicate-key error by id when the key lookup fails', async () => {
      const { deps, repository } = makeDeps();
      vi.spyOn(repository, 'findByIdempotencyKey')
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('read failed'));
      vi.spyOn(repository, 'createJob').mockRejectedValueOnce(Object.assign(new Error('E11000'), { code: 11000 }));
      await expect(createVideoJob({ ...keyless, idempotencyKey: 'k1' }, deps)).rejects.toThrow('E11000');
      expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    });

    it('releases the hold once when the job is confirmed absent', async () => {
      const { deps, repository } = makeDeps();
      vi.spyOn(repository, 'createJob').mockRejectedValueOnce(new Error('write failed'));
      await expect(createVideoJob(keyless, deps)).rejects.toThrow('write failed');
      expect(repository.jobs.size).toBe(0);
      expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    });

    it('keeps the hold and alarms when the lookup itself fails', async () => {
      const { deps, repository } = makeDeps();
      const error = vi.spyOn(deps.logger, 'error');
      const create = vi.spyOn(repository, 'createJob').mockRejectedValueOnce(new Error('write failed'));
      vi.spyOn(repository, 'findById').mockRejectedValueOnce(new Error('read failed'));
      await expect(createVideoJob(keyless, deps)).rejects.toThrow('write failed');
      expect(releaseCreditHold).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith('video_job_create_ambiguous', {
        jobId: create.mock.calls[0][0].id,
        ownerId: 'u1',
        reservedCredits: expect.any(Number),
        error: expect.any(Error),
      });
    });

    it('rethrows the original error when the release itself fails', async () => {
      const { deps, repository } = makeDeps();
      const error = vi.spyOn(deps.logger, 'error');
      vi.spyOn(repository, 'createJob').mockRejectedValueOnce(new Error('write failed'));
      vi.mocked(releaseCreditHold).mockRejectedValueOnce(new Error('refund failed'));
      await expect(createVideoJob(keyless, deps)).rejects.toThrow('write failed');
      expect(error).toHaveBeenCalledWith('video_job_create_cleanup_failed', expect.objectContaining({ ownerId: 'u1' }));
    });
  });

  it('rethrows the enqueue error when failing the unqueued job also fails', async () => {
    const { deps, repository } = makeDeps({
      enqueue: vi.fn(async () => {
        throw new Error('SQS down');
      }),
    });
    const error = vi.spyOn(deps.logger, 'error');
    vi.spyOn(repository, 'commit').mockRejectedValueOnce(new Error('mongo down'));
    await expect(createVideoJob({ user, request: validRequest, source: 'api' }, deps)).rejects.toThrow('SQS down');
    expect(error).toHaveBeenCalledWith(
      'video_job_create_cleanup_failed',
      expect.objectContaining({ jobId: expect.any(String), ownerId: 'u1' })
    );
  });

  it('releases the hold and fails the job when enqueue throws', async () => {
    const { deps, repository } = makeDeps({
      enqueue: vi.fn(async () => {
        throw new Error('SQS down');
      }),
    });
    await expect(createVideoJob({ user, request: validRequest, source: 'api' }, deps)).rejects.toThrow('SQS down');
    const [job] = [...repository.jobs.values()];
    expect(job.state).toBe('failed');
    expect(job.error?.code).toBe('enqueue_failed');
    expect(job.nextPollAt).toBeNull();
    expect(job.settledCredits).toBe(0);
    expect(job.terminalHandledAt).toBeTruthy();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  it('succeeds when the enqueue errors but a worker already started the job: the send landed', async () => {
    const { deps, repository } = makeDeps();
    deps.enqueue = vi.fn(async (jobId: string) => {
      await repository.acquireLease(jobId, deps.now(), new Date(deps.now().getTime() + 330_000));
      throw new Error('SQS ack lost');
    });
    const result = await createVideoJob({ user, request: validRequest, source: 'api' }, deps);
    expect(result).toMatchObject({ ok: true, created: true, job: { state: 'pending' } });
    expect(releaseCreditHold).not.toHaveBeenCalled();
  });
});

describe('createVideoJob with a completion run', () => {
  const run = { runId: 'run-1', role: 'worker' as const, purpose: 'tool' as const };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(holdCredits).mockImplementation(async params => fakeHold(params));
  });

  it('claims the whole hold against the run and persists the claim and the run on the job', async () => {
    const budget = createFakeRunBudget();
    const { deps } = makeDeps({ runBudget: budget.adapters });
    const result = await createVideoJob({ user, request: validRequest, source: 'api', run }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const reserved = result.job.creditHold?.reservedCredits;
    expect(reserved).toBeGreaterThan(0);
    expect(result.job).toMatchObject({ run, runClaim: { runId: 'run-1', credits: reserved } });
    expect(budget.state.committedCredits).toBe(reserved);
  });

  it('refuses with run_budget_exhausted and leaves no hold and no job when the job does not fit', async () => {
    const budget = createFakeRunBudget({ budgetCredits: 1 });
    const { deps, repository } = makeDeps({ runBudget: budget.adapters });
    await expect(createVideoJob({ user, request: validRequest, source: 'api', run }, deps)).rejects.toMatchObject({
      additionalInfo: { errorCode: 'run_budget_exhausted' },
    });
    expect(holdCredits).not.toHaveBeenCalled();
    expect(repository.jobs.size).toBe(0);
    expect(deps.enqueue).not.toHaveBeenCalled();
  });

  it('returns the claim when the hold is refused', async () => {
    const budget = createFakeRunBudget();
    vi.mocked(holdCredits).mockRejectedValueOnce(insufficientCreditsError('You do not have enough credits'));
    const { deps } = makeDeps({ runBudget: budget.adapters });
    const result = await createVideoJob({ user, request: validRequest, source: 'api', run }, deps);
    expect(result).toMatchObject({ ok: false, code: 'insufficient_credits' });
    expect(budget.state.committedCredits).toBe(0);
  });

  it('returns the claim with the hold when the job cannot be queued', async () => {
    const budget = createFakeRunBudget();
    const { deps } = makeDeps({
      runBudget: budget.adapters,
      enqueue: vi.fn(async () => Promise.reject(new Error('sqs'))),
    });
    await expect(createVideoJob({ user, request: validRequest, source: 'api', run }, deps)).rejects.toThrow('sqs');
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(budget.state.committedCredits).toBe(0);
  });

  it('does not claim again for an idempotent replay', async () => {
    const budget = createFakeRunBudget();
    const { deps } = makeDeps({ runBudget: budget.adapters });
    const first = await createVideoJob({ user, request: validRequest, source: 'api', idempotencyKey: 'k1', run }, deps);
    const second = await createVideoJob(
      { user, request: validRequest, source: 'api', idempotencyKey: 'k1', run },
      deps
    );
    expect(second).toMatchObject({ ok: true, created: false, job: { id: first.ok && first.job.id } });
    expect(budget.adapters.claim).toHaveBeenCalledTimes(1);
    expect(holdCredits).toHaveBeenCalledTimes(1);
  });

  it('claims nothing when credits are not enforced', async () => {
    const budget = createFakeRunBudget();
    const { deps } = makeDeps({
      runBudget: budget.adapters,
      getSettings: async () => ({ enforceCredits: false, videoGeneration: undefined }),
    });
    const result = await createVideoJob({ user, request: validRequest, source: 'api', run }, deps);
    expect(result).toMatchObject({ ok: true, job: { creditHold: null, run } });
    expect(result.ok && result.job.runClaim).toBeUndefined();
    expect(budget.adapters.claim).not.toHaveBeenCalled();
  });

  it('touches no run budget without a run', async () => {
    const budget = createFakeRunBudget();
    const { deps } = makeDeps({ runBudget: budget.adapters });
    const result = await createVideoJob({ user, request: validRequest, source: 'api' }, deps);
    expect(result.ok).toBe(true);
    expect(result.ok && result.job).not.toHaveProperty('run');
    expect(result.ok && result.job).not.toHaveProperty('runClaim');
    expect(budget.adapters.transact).not.toHaveBeenCalled();
  });
});

describe('createVideoJob and the free-tier daily cap', () => {
  const refusal = { message: 'Daily free-tier credit limit reached. Try again tomorrow.', retryAfterSeconds: 3_600 };
  const input = { user, request: validRequest, source: 'api' as const };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(holdCredits).mockImplementation(async params => fakeHold(params));
  });

  it('refuses a capped user with a 429, holding nothing and creating no job', async () => {
    const checkDailySpendCap = vi.fn(async () => refusal);
    const { deps, repository } = makeDeps({ checkDailySpendCap });
    expect(await createVideoJob(input, deps)).toEqual({
      ok: false,
      status: 429,
      code: 'daily_limit_reached',
      ...refusal,
    });
    expect(checkDailySpendCap).toHaveBeenCalledWith({ userId: 'u1', billingOrganizationId: null });
    expect(holdCredits).not.toHaveBeenCalled();
    expect(deps.enqueue).not.toHaveBeenCalled();
    expect(repository.jobs.size).toBe(0);
  });

  it('checks the cap against the billed organization and creates the job when it passes', async () => {
    const checkDailySpendCap = vi.fn(async () => undefined);
    const { deps } = makeDeps({ checkDailySpendCap });
    const result = await createVideoJob({ ...input, user: { id: 'u1', organizationId: 'org1' } }, deps);
    expect(result).toMatchObject({ ok: true, created: true });
    expect(checkDailySpendCap).toHaveBeenCalledWith({ userId: 'u1', billingOrganizationId: 'org1' });
  });

  it('replays an idempotent request after the cap is reached', async () => {
    const checkDailySpendCap = vi.fn<() => Promise<typeof refusal | undefined>>(async () => undefined);
    const { deps } = makeDeps({ checkDailySpendCap });
    const first = await createVideoJob({ ...input, idempotencyKey: 'k1' }, deps);
    checkDailySpendCap.mockResolvedValue(refusal);
    const second = await createVideoJob({ ...input, idempotencyKey: 'k1' }, deps);
    expect(second).toMatchObject({ ok: true, created: false });
    expect(second.ok && second.job.id).toBe(first.ok && first.job.id);
  });

  it('does not check the cap while credits are not enforced', async () => {
    const checkDailySpendCap = vi.fn(async () => refusal);
    const { deps } = makeDeps({
      checkDailySpendCap,
      getSettings: async () => ({ enforceCredits: false, videoGeneration: undefined }),
    });
    expect(await createVideoJob(input, deps)).toMatchObject({ ok: true });
    expect(checkDailySpendCap).not.toHaveBeenCalled();
  });
});
