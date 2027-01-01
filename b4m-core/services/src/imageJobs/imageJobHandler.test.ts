import { observeImageProviderUsage } from '@bike4mind/common';
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import {
  ALL_IMAGE_MODELS,
  BFL_IMAGE_MODELS,
  CreditHolderType,
  IMAGE_MODEL_CATALOG,
  ImageModels,
  type ImageModels as ImageModelId,
} from '@bike4mind/common';
import {
  createImageProviderRegistry,
  ProviderOutputTooLargeError,
  ProviderOutputUnavailableError,
  ProviderSubmitError,
  type AsyncImageProvider,
  type ImageProvider,
  type ProviderPollResult,
  type ProviderTerminalResult,
} from '@bike4mind/utils/imageProviders';
import { Logger } from '@bike4mind/observability';
import { createInMemoryGenerationJobRepository } from '../generationJobs/__test__/inMemoryGenerationJobRepository';
import { GenerationJobEngine } from '../generationJobs/engine';
import type { CreditHoldAdapters } from '../creditService/creditHold';
import { createImageJobs } from './createImageJobs';
import { createImageJobHandler } from './imageJobHandler';
import type { CreateImageJobsDeps, CreateImageJobsResult, ImageJob } from './types';

vi.mock('../creditService/creditHold', () => ({
  holdCredits: vi.fn(),
  releaseCreditHold: vi.fn(async () => undefined),
  settleCreditHold: vi.fn(async (_hold: unknown, charged: number) => charged),
}));
import { holdCredits, releaseCreditHold, settleCreditHold } from '../creditService/creditHold';

// Before the scheduled image-model sunsets, so these cases hold whatever today is.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

// creditHold is module-mocked, so the adapters are never touched.
const unusedCredits = {} as CreditHoldAdapters;

const OPENAI_IMAGE_MODEL_IDS = ALL_IMAGE_MODELS.filter(id => IMAGE_MODEL_CATALOG[id].provider === 'openai');
const MODEL = ImageModels.GPT_IMAGE_2;
const SOURCE_FILE_ID = 'a'.repeat(24);
const MASK_FILE_ID = 'b'.repeat(24);
const PNG_BYTES = Buffer.from('fake-png-bytes');

type Generate = Extract<ImageProvider, { mode: 'sync' }>['generate'];

const succeeded: ProviderTerminalResult = {
  status: 'succeeded',
  output: { kind: 'inline', base64: PNG_BYTES.toString('base64'), contentType: 'image/png' },
};

const makeProvider = (generate: Generate): ImageProvider & { fetchOutput: ReturnType<typeof vi.fn> } => ({
  mode: 'sync',
  id: 'openai',
  models: OPENAI_IMAGE_MODEL_IDS as ImageModelId[],
  generate,
  fetchOutput: vi.fn(async () => PNG_BYTES),
});

const setup = (generate: Generate, overrides: Partial<CreateImageJobsDeps> = {}) => {
  let clock = new Date('2026-10-13T00:00:00Z');
  const repository = createInMemoryGenerationJobRepository({ now: () => clock });
  const queue: string[] = [];
  const provider = makeProvider(generate);
  const deps: CreateImageJobsDeps = {
    assertModelAdmission: vi.fn(async () => {}),
    repository,
    providers: createImageProviderRegistry([provider]),
    getSettings: async () => ({ enforceCredits: true }),
    resolveApiKey: vi.fn(async () => 'key'),
    loadInputFile: vi.fn(async () => ({ bytes: Buffer.from('input'), mimeType: 'image/png' })),
    moderate: vi.fn(async () => ({ blocked: false as const })),
    checkStorageFor: async () => undefined,
    saveToFiles: vi.fn(async ({ generation: { jobId } }: { generation: { jobId: string } }) => ({
      saved: true as const,
      fileId: `file-${jobId}`,
      s3Key: `files/${jobId}.png`,
      fileName: 'image.png',
    })),
    saveToGeneratedBucket: vi.fn(async ({ key }: { key: string }) => ({ s3Key: key })),
    credits: unusedCredits,
    enqueue: vi.fn(async (jobId: string) => {
      queue.push(jobId);
    }),
    recordUsage: vi.fn(async () => undefined),
    now: () => clock,
    logger: new Logger({ metadata: { test: 'imageJobHandler' } }),
    engine: { failBeforeStart: (jobId, error) => engine.failBeforeStart(jobId, error) },
    ...overrides,
  };
  const engine = new GenerationJobEngine({
    repository,
    handlers: [createImageJobHandler(deps)],
    enqueue: deps.enqueue,
    notify: async () => undefined,
    now: () => clock,
    logger: deps.logger,
    leaseMs: 330_000,
  });
  const runToCompletion = async () => {
    for (let i = 0; i < 20 && queue.length; i++) {
      const jobId = queue.shift();
      if (!jobId) break;
      clock = new Date(clock.getTime() + 60_000);
      await engine.step(jobId);
    }
  };
  const jobOf = (created: CreateImageJobsResult): ImageJob => {
    if (!created.ok) throw new Error(`createImageJobs refused: ${created.code}`);
    const job = repository.jobs.get(created.jobs[0].id);
    if (!job || job.kind !== 'image') throw new Error('image job vanished');
    return job;
  };
  return { deps, repository, engine, provider, runToCompletion, jobOf };
};

const user = { id: 'u1', organizationId: null };
const request = (extra: Record<string, unknown> = {}) => ({
  model: MODEL,
  mode: 'generate',
  prompt: 'a red bicycle',
  ...extra,
});
const editRequest = () =>
  request({
    mode: 'edit',
    inputs: [
      { role: 'edit_source', fileId: SOURCE_FILE_ID },
      { role: 'mask', fileId: MASK_FILE_ID },
    ],
  });

const create = (t: ReturnType<typeof setup>, req: Record<string, unknown> = request()) =>
  createImageJobs({ user, request: req, count: 1, source: 'studio' }, t.deps);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(holdCredits).mockImplementation(async params => ({
    ownerId: params.userId,
    ownerType: CreditHolderType.User,
    userId: params.userId,
    organizationId: null,
    reservedCredits: params.requiredCredits,
    balanceAfterHold: 1000,
  }));
});

describe('image job handler through the real engine', () => {
  it('links a chat-made job output to its quest and bills it to that quest', async () => {
    const t = setup(vi.fn<Generate>(async () => succeeded));
    const created = await createImageJobs(
      { user, request: request(), count: 1, source: 'agent', questId: 'q-1' },
      t.deps
    );
    const job = t.jobOf(created);
    expect(await t.engine.step(job.id)).toBe('terminal');
    expect(t.deps.saveToFiles).toHaveBeenCalledWith(expect.objectContaining({ questId: 'q-1' }));
    expect(vi.mocked(settleCreditHold).mock.calls[0][2]).toMatchObject({ sessionId: 'q-1', questId: 'q-1' });
  });

  it("counts a delivered chat-made image once on its notebook's badge", async () => {
    const countNotebookImage = vi.fn(async () => undefined);
    const t = setup(
      vi.fn<Generate>(async () => succeeded),
      { countNotebookImage }
    );
    const created = await createImageJobs(
      { user, request: request(), count: 1, source: 'agent', questId: 'q-1' },
      t.deps
    );
    await t.runToCompletion();
    expect(t.jobOf(created).state).toBe('succeeded');
    expect(countNotebookImage).toHaveBeenCalledTimes(1);
    expect(countNotebookImage).toHaveBeenCalledWith('q-1');
  });

  it('counts nothing for a Studio job or a blocked chat job, and a failed count never fails the job', async () => {
    const countNotebookImage = vi.fn(async () => undefined);
    const studio = setup(
      vi.fn<Generate>(async () => succeeded),
      { countNotebookImage }
    );
    await create(studio);
    await studio.runToCompletion();

    const blocked = setup(
      vi.fn<Generate>(async () => succeeded),
      { countNotebookImage, moderate: vi.fn(async () => ({ blocked: true as const, reason: 'no' })) }
    );
    await createImageJobs({ user, request: request(), count: 1, source: 'agent', questId: 'q-1' }, blocked.deps);
    await blocked.runToCompletion();
    expect(countNotebookImage).not.toHaveBeenCalled();

    const throwing = setup(
      vi.fn<Generate>(async () => succeeded),
      {
        countNotebookImage: vi.fn(async () => {
          throw new Error('db down');
        }),
      }
    );
    const created = await createImageJobs(
      { user, request: request(), count: 1, source: 'agent', questId: 'q-1' },
      throwing.deps
    );
    await throwing.runToCompletion();
    expect(throwing.jobOf(created).state).toBe('succeeded');
  });

  describe('the inputs a batch marks for deletion', () => {
    const editBatch = (t: ReturnType<typeof setup>, count: number) =>
      createImageJobs(
        { user, request: editRequest(), count, source: 'agent', questId: 'q-1', discardInputFileIds: [MASK_FILE_ID] },
        t.deps
      );

    it('stores them on each job and deletes them once, after the last job of the batch ends', async () => {
      const discardInputFiles = vi.fn(async () => undefined);
      // A batch of two runs the batch spend cap check; with no user found it lets the batch through.
      const batchCredits = {
        users: { findById: vi.fn(async () => null) },
        spendFreezes: { findActiveForSubject: vi.fn(async () => null) },
      } as unknown as CreditHoldAdapters;
      const t = setup(
        vi.fn<Generate>(async () => succeeded),
        { discardInputFiles, credits: batchCredits }
      );
      const created = await editBatch(t, 2);
      if (!created.ok) throw new Error('refused');
      const [first, second] = created.jobs;
      expect(first.payload.discardInputFileIds).toEqual([MASK_FILE_ID]);

      expect(await t.engine.step(first.id)).toBe('terminal');
      expect(discardInputFiles).not.toHaveBeenCalled();

      expect(await t.engine.step(second.id)).toBe('terminal');
      expect(discardInputFiles).toHaveBeenCalledTimes(1);
      expect(discardInputFiles).toHaveBeenCalledWith('u1', [MASK_FILE_ID]);
    });

    it('deletes them after a failed job too, and a failed delete never changes the job outcome', async () => {
      const discardInputFiles = vi.fn(async () => {
        throw new Error('storage down');
      });
      const t = setup(
        vi.fn<Generate>(async () => ({ status: 'failed', retryable: false, message: 'bad request', raw: {} })),
        { discardInputFiles }
      );
      const created = await editBatch(t, 1);
      await t.runToCompletion();
      expect(t.jobOf(created).state).toBe('failed');
      expect(discardInputFiles).toHaveBeenCalledWith('u1', [MASK_FILE_ID]);
    });

    it('stores nothing and deletes nothing when the batch marks no inputs', async () => {
      const discardInputFiles = vi.fn(async () => undefined);
      const t = setup(
        vi.fn<Generate>(async () => succeeded),
        { discardInputFiles }
      );
      const created = await createImageJobs(
        { user, request: editRequest(), count: 1, source: 'agent', questId: 'q-1' },
        t.deps
      );
      await t.runToCompletion();
      expect(t.jobOf(created).payload).not.toHaveProperty('discardInputFileIds');
      expect(discardInputFiles).not.toHaveBeenCalled();
    });
  });

  it('preserves private aggregate usage through normalized output and terminal recording', async () => {
    const imageProviderUsage = observeImageProviderUsage(
      { usage: { input_tokens: 0, output_tokens: 15, total_tokens: 15 } },
      'generate',
      'attempt-1',
      MODEL
    );
    const t = setup(vi.fn<Generate>(async () => ({ ...succeeded, imageProviderUsage })));
    const created = await create(t);
    await t.engine.step(t.jobOf(created).id);
    const done = t.jobOf(created);
    expect(done.payload.imageProviderUsage).toEqual(imageProviderUsage);
    expect(t.deps.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        job: expect.objectContaining({ payload: expect.objectContaining({ imageProviderUsage }) }),
        status: 'ok',
      })
    );
    expect(done.payload.output?.bytes).toBe(PNG_BYTES.byteLength);
    expect(settleCreditHold).toHaveBeenCalledTimes(1);
  });

  it('generates, moderates, saves to Files and settles the hold', async () => {
    const generate = vi.fn<Generate>(async () => succeeded);
    const t = setup(generate);
    const created = await create(t);
    const job = t.jobOf(created);
    expect(await t.engine.step(job.id)).toBe('terminal');

    const done = t.jobOf(created);
    expect(done.state).toBe('succeeded');
    expect(done.payload.output).toMatchObject({
      location: 'files',
      fileId: `file-${job.id}`,
      contentType: 'image/png',
      bytes: PNG_BYTES.byteLength,
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(
      job.payload.request,
      { images: [] },
      expect.objectContaining({ apiKey: 'key' })
    );
    expect(t.deps.moderate).toHaveBeenCalledWith(expect.objectContaining({ bytes: PNG_BYTES, mimeType: 'image/png' }));
    expect(t.deps.saveToFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        bytes: PNG_BYTES,
        contentType: 'image/png',
        generation: {
          generator: 'image',
          provider: 'openai',
          modelId: MODEL,
          jobId: job.id,
          prompt: 'a red bicycle',
          request: job.payload.request,
        },
      })
    );
    expect(vi.mocked(t.deps.saveToFiles).mock.calls[0][0]).not.toHaveProperty('derivedFrom');
    expect(settleCreditHold).toHaveBeenCalledTimes(1);
    expect(vi.mocked(settleCreditHold).mock.calls[0][2]).toMatchObject({
      type: 'image_generation_usage',
      model: MODEL,
    });
    expect(releaseCreditHold).not.toHaveBeenCalled();
    expect(t.deps.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ status: 'ok' }));
  });

  it('passes resolved inputs to the provider, records lineage, and settles an edit as image_edit_usage', async () => {
    const generate = vi.fn<Generate>(async () => succeeded);
    const t = setup(generate, {
      loadInputFile: vi.fn(async (_userId: string, fileId: string) => ({
        bytes: Buffer.from(`bytes-${fileId}`),
        mimeType: fileId === MASK_FILE_ID ? 'image/jpeg' : 'image/webp',
      })),
    });
    const created = await create(t, editRequest());
    const job = t.jobOf(created);
    await t.runToCompletion();

    expect(t.jobOf(created).state).toBe('succeeded');
    expect(t.deps.loadInputFile).toHaveBeenCalledWith('u1', SOURCE_FILE_ID);
    expect(t.deps.loadInputFile).toHaveBeenCalledWith('u1', MASK_FILE_ID);
    expect(generate).toHaveBeenCalledWith(
      job.payload.request,
      {
        images: [
          { role: 'edit_source', bytes: Buffer.from(`bytes-${SOURCE_FILE_ID}`), mimeType: 'image/webp' },
          { role: 'mask', bytes: Buffer.from(`bytes-${MASK_FILE_ID}`), mimeType: 'image/jpeg' },
        ],
      },
      expect.anything()
    );
    expect(t.deps.saveToFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        derivedFrom: [
          { fileId: SOURCE_FILE_ID, role: 'edit_source', jobId: job.id },
          { fileId: MASK_FILE_ID, role: 'mask', jobId: job.id },
        ],
      })
    );
    expect(vi.mocked(settleCreditHold).mock.calls[0][2]).toMatchObject({ type: 'image_edit_usage' });
  });

  it('falls back to the generated bucket when Files refuses', async () => {
    const t = setup(
      vi.fn<Generate>(async () => succeeded),
      { saveToFiles: vi.fn(async () => ({ saved: false as const, reason: 'storage_limit' as const })) }
    );
    const created = await create(t);
    await t.runToCompletion();
    const job = t.jobOf(created);
    expect(job.state).toBe('succeeded');
    expect(job.payload.output).toMatchObject({ location: 'generated', s3Key: `generated-images/u1/${job.id}.png` });
    expect(job.payload.output?.fileId).toBeUndefined();
    expect(t.deps.saveToGeneratedBucket).toHaveBeenCalledWith(
      expect.objectContaining({ key: `generated-images/u1/${job.id}.png`, contentType: 'image/png' })
    );
  });

  it('moderates and stores a WebP render as image/webp', async () => {
    // A real 32x32 lossy WebP, the container gpt-image returns for outputFormat webp.
    const webp = Buffer.from(
      'UklGRkoAAABXRUJQVlA4ID4AAABQAwCdASogACAAPjEYikOiIaEUBAAgAwSygDsAfgAARr/YAAD+9r4H//zBK/IN2of//pcH6XB+lwf+i4AAAA==',
      'base64'
    );
    const t = setup(
      vi.fn<Generate>(async () => ({
        status: 'succeeded',
        output: { kind: 'inline', base64: webp.toString('base64'), contentType: 'image/webp' },
      })),
      { saveToFiles: vi.fn(async () => ({ saved: false as const, reason: 'storage_limit' as const })) }
    );
    t.provider.fetchOutput.mockResolvedValue(webp);
    const created = await create(t, request({ outputFormat: 'webp' }));
    await t.runToCompletion();

    const job = t.jobOf(created);
    expect(job.state).toBe('succeeded');
    expect(t.deps.moderate).toHaveBeenCalledWith(expect.objectContaining({ bytes: webp, mimeType: 'image/webp' }));
    expect(job.payload.output).toMatchObject({ contentType: 'image/webp', bytes: webp.byteLength });
    expect(t.deps.saveToGeneratedBucket).toHaveBeenCalledWith(
      expect.objectContaining({ key: `generated-images/u1/${job.id}.webp`, bytes: webp, contentType: 'image/webp' })
    );
  });

  it('fails a thrown moderation scan as orphaned_submit and releases the hold', async () => {
    const t = setup(
      vi.fn<Generate>(async () => succeeded),
      {
        moderate: vi.fn(async () => {
          throw new Error('scan down');
        }),
      }
    );
    const created = await create(t);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'orphaned_submit' } });
    expect(t.deps.saveToFiles).not.toHaveBeenCalled();
    expect(t.deps.saveToGeneratedBucket).not.toHaveBeenCalled();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).not.toHaveBeenCalled();
  });

  it('fails a thrown bucket fallback as orphaned_submit and releases the hold', async () => {
    const t = setup(
      vi.fn<Generate>(async () => succeeded),
      {
        saveToFiles: vi.fn(async () => ({ saved: false as const, reason: 'storage_limit' as const })),
        saveToGeneratedBucket: vi.fn(async () => {
          throw new Error('s3 down');
        }),
      }
    );
    const created = await create(t);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'orphaned_submit' } });
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).not.toHaveBeenCalled();
  });

  it('blocks on our own moderation: nothing saved, hold released not settled', async () => {
    const t = setup(
      vi.fn<Generate>(async () => succeeded),
      { moderate: vi.fn(async () => ({ blocked: true as const, reason: 'not allowed' })) }
    );
    const created = await create(t);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({
      state: 'blocked',
      error: { code: 'content_blocked', message: 'not allowed' },
    });
    expect(t.deps.saveToFiles).not.toHaveBeenCalled();
    expect(t.deps.saveToGeneratedBucket).not.toHaveBeenCalled();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).not.toHaveBeenCalled();
    expect(t.deps.recordUsage).not.toHaveBeenCalled();
  });

  it('settles a billed provider block and records it as a refusal', async () => {
    const t = setup(vi.fn<Generate>(async () => ({ status: 'blocked', billed: true, raw: {} })));
    const created = await create(t);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({
      state: 'blocked',
      error: { code: 'content_blocked' },
      payload: { billedBlock: true },
    });
    expect(settleCreditHold).toHaveBeenCalledTimes(1);
    expect(releaseCreditHold).not.toHaveBeenCalled();
    expect(t.deps.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ status: 'refusal' }));
    expect(t.deps.saveToFiles).not.toHaveBeenCalled();
  });

  it('releases an unbilled provider block', async () => {
    const t = setup(vi.fn<Generate>(async () => ({ status: 'blocked', billed: false, raw: {} })));
    const created = await create(t);
    await t.runToCompletion();
    expect(t.jobOf(created).state).toBe('blocked');
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).not.toHaveBeenCalled();
    expect(t.deps.recordUsage).not.toHaveBeenCalled();
  });

  it('fails a non-retryable provider failure without retrying and releases the hold', async () => {
    const generate = vi.fn<Generate>(async () => ({
      status: 'failed',
      retryable: false,
      message: 'bad request',
      raw: {},
    }));
    const t = setup(generate);
    const created = await create(t);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({
      state: 'failed',
      error: { code: 'provider_error', message: 'bad request' },
      settledCredits: 0,
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).not.toHaveBeenCalled();
  });

  it('retries a retryable provider failure and then succeeds', async () => {
    const generate = vi
      .fn<Generate>()
      .mockResolvedValueOnce({ status: 'failed', retryable: true, message: '429', raw: {} })
      .mockResolvedValueOnce(succeeded);
    const t = setup(generate);
    const error = vi.spyOn(t.deps.logger, 'error');
    const created = await create(t);
    await t.runToCompletion();
    expect(t.jobOf(created).state).toBe('succeeded');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalledWith('generation_job_orphaned_submit', expect.anything());
    expect(settleCreditHold).toHaveBeenCalledTimes(1);
  });

  it('fails a thrown generate as orphaned_submit, never calling it again, and releases the hold', async () => {
    const generate = vi.fn<Generate>(async () => {
      throw new Error('socket hang up');
    });
    const t = setup(generate);
    const created = await create(t);
    await t.runToCompletion();
    // A redelivered message must not resubmit either.
    await t.engine.step(t.jobOf(created).id);
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'orphaned_submit' } });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).not.toHaveBeenCalled();
    expect(t.deps.saveToFiles).not.toHaveBeenCalled();
  });

  it('fails input_image_not_found when an input vanished after create', async () => {
    const generate = vi.fn<Generate>(async () => succeeded);
    const t = setup(generate);
    const created = await create(t, editRequest());
    vi.mocked(t.deps.loadInputFile).mockResolvedValue(null);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'input_image_not_found' } });
    expect(generate).not.toHaveBeenCalled();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  it('fails provider_error without calling the provider when no API key is configured', async () => {
    const generate = vi.fn<Generate>(async () => succeeded);
    const t = setup(generate);
    const created = await create(t);
    vi.mocked(t.deps.resolveApiKey).mockResolvedValue(null);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'provider_error' } });
    expect(generate).not.toHaveBeenCalled();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).not.toHaveBeenCalled();
  });
});

describe('image job handler with an async (submit then poll) provider', () => {
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);
  const DELIVERY_URL = 'https://delivery.example/sample.png';
  const handle = { provider: 'bfl' as const, data: { id: 'task-1', pollingUrl: 'https://api.bfl.ai/v1/r' } };
  const fluxRequest = () => request({ model: ImageModels.FLUX_PRO_1_1 });

  const makeAsyncProvider = (polls: ProviderPollResult[]) => {
    const queue = [...polls];
    return {
      mode: 'async' as const,
      id: 'bfl' as const,
      models: BFL_IMAGE_MODELS,
      submit: vi.fn<AsyncImageProvider['submit']>(async () => handle),
      poll: vi.fn<AsyncImageProvider['poll']>(async () => queue.shift() ?? { status: 'running' }),
      fetchOutput: vi.fn<AsyncImageProvider['fetchOutput']>(async () => PNG_MAGIC),
    } satisfies AsyncImageProvider;
  };

  it('falls back to the payload for the submit mode of an unregistered provider', () => {
    const t = setupAsync([]);
    const handler = createImageJobHandler({ ...t.deps, providers: createImageProviderRegistry([]) });
    const job = (payload: Record<string, unknown>) =>
      ({ payload: { providerId: 'bfl', ...payload } }) as unknown as ImageJob;
    expect(handler.submitMode?.(job({ providerHandle: handle }))).toBe('async');
    expect(handler.submitMode?.(job({}))).toBe('sync');
  });

  const setupAsync = (polls: ProviderPollResult[]) => {
    const bfl = makeAsyncProvider(polls);
    const t = setup(
      vi.fn<Generate>(async () => succeeded),
      { providers: createImageProviderRegistry([bfl]) }
    );
    return { ...t, bfl };
  };

  const readyPoll: ProviderPollResult = {
    status: 'succeeded',
    output: { kind: 'url', url: DELIVERY_URL, requiresAuth: false },
  };

  it('submits, polls across steps, then downloads, moderates, saves and settles', async () => {
    const t = setupAsync([{ status: 'running' }, readyPoll]);
    const created = await create(t, fluxRequest());
    const job = t.jobOf(created);

    expect(await t.engine.step(job.id)).toBe('advanced');
    expect(t.jobOf(created)).toMatchObject({ state: 'running', payload: { providerHandle: handle } });

    await t.runToCompletion();
    const done = t.jobOf(created);
    expect(done.state).toBe('succeeded');
    expect(t.bfl.submit).toHaveBeenCalledTimes(1);
    expect(t.bfl.poll).toHaveBeenCalledTimes(2);
    expect(t.bfl.fetchOutput).toHaveBeenCalledWith(readyPoll.output, expect.objectContaining({ apiKey: 'key' }));
    // A delivery URL carries no type: the bytes are sniffed.
    expect(t.deps.moderate).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'image/png' }));
    expect(done.payload.output).toMatchObject({ location: 'files', contentType: 'image/png' });
    // The handle and delivery URL only drive the steps; the terminal payload drops them.
    expect(done.payload).not.toHaveProperty('providerHandle');
    expect(done.payload).not.toHaveProperty('providerOutput');
    expect(t.deps.saveToFiles).toHaveBeenCalledWith(
      expect.objectContaining({ generation: expect.objectContaining({ provider: 'bfl' }) })
    );
    expect(settleCreditHold).toHaveBeenCalledTimes(1);
    expect(releaseCreditHold).not.toHaveBeenCalled();
  });

  it('lets a running async job be cancelled, unlike a sync one mid-call', async () => {
    const t = setupAsync([{ status: 'running' }]);
    const created = await create(t, fluxRequest());
    const job = t.jobOf(created);
    await t.engine.step(job.id);
    const outcome = await t.engine.requestCancel(t.jobOf(created));
    expect(outcome.status).toBe('requested');
  });

  it('fails a definitive, non-retryable submit rejection and releases the hold', async () => {
    const t = setupAsync([]);
    t.bfl.submit.mockRejectedValue(new ProviderSubmitError('422 invalid', true, { status: 422 }, false));
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'provider_error' } });
    expect(t.bfl.submit).toHaveBeenCalledTimes(1);
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  it('fails a submit with an unknown outcome as orphaned_submit, never resubmitting', async () => {
    const t = setupAsync([]);
    t.bfl.submit.mockRejectedValue(new Error('socket hang up'));
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'orphaned_submit' } });
    expect(t.bfl.submit).toHaveBeenCalledTimes(1);
  });

  it('blocks on a provider moderation verdict and releases the hold', async () => {
    const t = setupAsync([{ status: 'blocked', reason: 'Content Moderated', raw: {} }]);
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'blocked', error: { code: 'content_blocked' } });
    expect(t.bfl.fetchOutput).not.toHaveBeenCalled();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  it('refuses inline output from an async provider: its bytes would ride on the payload', async () => {
    const t = setupAsync([
      {
        status: 'succeeded',
        output: { kind: 'inline', base64: PNG_MAGIC.toString('base64'), contentType: 'image/png' },
      },
    ]);
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'provider_error' } });
  });

  it('fails a download that is not an image', async () => {
    const t = setupAsync([readyPoll]);
    t.bfl.fetchOutput.mockResolvedValue(Buffer.from('<html>expired</html>'));
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'provider_error' } });
    expect(t.deps.moderate).not.toHaveBeenCalled();
    expect(t.deps.saveToFiles).not.toHaveBeenCalled();
  });

  it('fails an expired delivery link without retrying the download', async () => {
    const t = setupAsync([readyPoll]);
    t.bfl.fetchOutput.mockRejectedValue(new ProviderOutputUnavailableError(410));
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'provider_error' } });
    expect(t.bfl.fetchOutput).toHaveBeenCalledTimes(1);
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  it('fails an output over the size cap as output_too_large and releases the hold', async () => {
    const t = setupAsync([readyPoll]);
    t.bfl.fetchOutput.mockRejectedValue(new ProviderOutputTooLargeError(10, 11));
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'output_too_large' } });
    expect(t.deps.saveToFiles).not.toHaveBeenCalled();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  it('fails a poll that reports a definitive failure and releases the hold', async () => {
    const t = setupAsync([{ status: 'failed', retryable: false, message: 'render failed', raw: {} }]);
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'provider_error' } });
    expect(t.bfl.fetchOutput).not.toHaveBeenCalled();
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });

  it('retries the store step when the moderation scan throws, saving once', async () => {
    const t = setupAsync([readyPoll]);
    vi.mocked(t.deps.moderate).mockRejectedValueOnce(new Error('scan down'));
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created).state).toBe('succeeded');
    expect(t.bfl.poll).toHaveBeenCalledTimes(1);
    expect(t.deps.moderate).toHaveBeenCalledTimes(2);
    expect(t.deps.saveToFiles).toHaveBeenCalledTimes(1);
    expect(settleCreditHold).toHaveBeenCalledTimes(1);
  });

  it('retries the store step when saving throws, saving once it succeeds', async () => {
    const t = setupAsync([readyPoll]);
    const saved = t.deps.saveToFiles as ReturnType<typeof vi.fn>;
    const original = saved.getMockImplementation()!;
    saved.mockRejectedValueOnce(new Error('db down')).mockImplementation(original);
    const created = await create(t, fluxRequest());
    await t.runToCompletion();
    expect(t.jobOf(created).state).toBe('succeeded');
    expect(releaseCreditHold).not.toHaveBeenCalled();
  });

  it.each(['poll', 'store'] as const)('fails provider_error when the API key is gone at the %s step', async step => {
    const t = setupAsync([readyPoll]);
    const created = await create(t, fluxRequest());
    if (step === 'store') await t.engine.step(t.jobOf(created).id);
    await t.engine.step(t.jobOf(created).id);
    if (step === 'store') await t.engine.step(t.jobOf(created).id);
    vi.mocked(t.deps.resolveApiKey).mockResolvedValue(null as never);
    await t.runToCompletion();
    expect(t.jobOf(created)).toMatchObject({ state: 'failed', error: { code: 'provider_error' } });
    expect(releaseCreditHold).toHaveBeenCalledTimes(1);
  });
});
