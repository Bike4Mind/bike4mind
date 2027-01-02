const imageUsageWire = vi.hoisted(() => ({ enabled: false, generate: vi.fn(), edit: vi.fn() }));
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ImageGenerationBodySchema, ImageGenerationService } from './ImageGeneration';
import type { SaveGeneratedAssetFn } from './saveGeneratedImage';
import { SUMMARIZATION_CONFIG } from './ChatCompletionFeatures';
import {
  BadRequestError,
  CREDITS_PER_USD_COST,
  CreditHolderType,
  ImageModels,
  MAX_REFERENCE_IMAGES,
  ModelBackend,
  type ISessionDocument,
  type ModelInfo,
  monthlySpendPeriod,
  insufficientCreditsError,
  usdToCredits,
} from '@bike4mind/common';
import { getAvailableModels } from '@bike4mind/llm-adapters';
import { ClientMessageSender, getSettingsMap } from '@bike4mind/utils';
import { OMITTED_QUALITY_TIER, OpenAIImageCostCalculator } from './imageCostCalculator/OpenAIImageCostCalculator';
import { estimateImageCredits } from '../imageCost';
import type { Logger } from '@bike4mind/observability';
import { silentLogger, statusLog } from '../__tests__/utils/testUtils';
import {
  getSettingsValue,
  ImageModerationBlockedError,
  ImageProviderUnavailableError,
  OpenaiModerationsService,
} from '@bike4mind/utils';
import { getEffectiveLLMApiKeys } from '../apiKeyService';
import { moderateImageOrThrow } from './imageModerationGate';
import { startQuestHeartbeat } from './questHeartbeat';

// Before the scheduled image-model sunsets, so these cases hold whatever today is.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const notFrozen = { findActiveForSubject: async () => null };
const noKeySpend = {
  userApiKeys: { findSpendState: async () => null, incrementSpend: async () => undefined },
  oauthGrants: {
    findSpendState: async () => null,
    findSpendStateById: async () => null,
    incrementMonthlySpend: async () => undefined,
    incrementMonthlySpendById: async () => undefined,
  },
};

// The real stochastic rounding, with its draw pinned so the final debit is assertable.
const { settlementDraw } = vi.hoisted(() => ({ settlementDraw: vi.fn(() => 0.5) }));
vi.mock('@bike4mind/common', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/common')>();
  return {
    ...actual,
    usdToCreditsStochastic: (usd: number) => actual.usdToCreditsStochastic(usd, () => settlementDraw()),
  };
});
beforeEach(() => {
  settlementDraw.mockReturnValue(0.5);
});

vi.mock('@bike4mind/llm-adapters', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/llm-adapters')>();
  return { ...actual, getAvailableModels: vi.fn() };
});

vi.mock('../apiKeyService', async importOriginal => {
  const actual = await importOriginal<typeof import('../apiKeyService')>();
  return { ...actual, getEffectiveLLMApiKeys: vi.fn(async () => ({ gemini: 'gemini-key' })) };
});

const mockGeminiEdit = vi.fn();
const mockGeminiGenerate = vi.fn();
const mockKontextTransform = vi.fn();
vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/utils')>();
  return {
    ...actual,
    aiImageService: vi.fn((...args: Parameters<typeof actual.aiImageService>) =>
      imageUsageWire.enabled
        ? actual.aiImageService(args[0], args[1], { ...args[2], log: vi.fn() } as Logger, args[3], args[4])
        : {
            edit: mockGeminiEdit,
            generate: mockGeminiGenerate,
            transform: mockKontextTransform,
          }
    ),
    getSettingsMap: vi.fn().mockResolvedValue({}),
    getSettingsValue: vi.fn(actual.getSettingsValue),
    ClientMessageSender: vi.fn().mockImplementation(function () {
      return { sendToClient: vi.fn().mockResolvedValue(undefined) };
    }),
  };
});

vi.mock('./imageModerationGate', () => ({ moderateImageOrThrow: vi.fn(async () => undefined) }));

vi.mock('./questHeartbeat', async importOriginal => ({
  ...(await importOriginal<typeof import('./questHeartbeat')>()),
  startQuestHeartbeat: vi.fn().mockResolvedValue(() => undefined),
}));

// A fake ImageCreditHolds port: hold reserves the estimate, settle keeps the draw, release is a no-op.
const makeCreditHolds = () => ({
  hold: vi.fn(async (params: { userId: string; organizationId: string | null; requiredCredits: number }) => ({
    ownerId: params.organizationId ?? params.userId,
    ownerType: params.organizationId ? CreditHolderType.Organization : CreditHolderType.User,
    userId: params.userId,
    organizationId: params.organizationId,
    reservedCredits: params.requiredCredits,
    balanceAfterHold: 0,
  })),
  settle: vi.fn(async (_hold: unknown, chargedCredits: number) => chargedCredits),
  release: vi.fn(async () => undefined),
});

const makeService = (overrides: {
  invokeSummarizeSession?: ReturnType<typeof vi.fn>;
  session?: Partial<ISessionDocument> | null;
  totalQuests?: number;
}) => {
  const findById = vi.fn(async () =>
    overrides.session === null ? null : ({ id: 'session1', ...overrides.session } as ISessionDocument)
  );
  const count = vi.fn(async () => overrides.totalQuests ?? 0);

  const service = new ImageGenerationService({
    assertModelAdmission: async () => {},
    db: { sessions: { findById }, quests: { count } },
    invokeSummarizeSession: overrides.invokeSummarizeSession,
  } as any);
  return { service, findById, count };
};

// Test bodies omit fields the schema defaults, so the cast is confined to one place.
const imageBody = (model: string, extra: Record<string, unknown> = {}) =>
  ({ sessionId: 'session1', prompt: 'a cutout icon', model, fabFileIds: [], ...extra }) as never;

describe('ImageGenerationService.maybeSummarizeAfterImage', () => {
  it('does nothing when invokeSummarizeSession is not configured', async () => {
    const { service, findById } = makeService({ invokeSummarizeSession: undefined });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).maybeSummarizeAfterImage('session1', 'requester-1', silentLogger);
    expect(findById).not.toHaveBeenCalled();
  });

  it('invokes the callback with the trigger returned by shouldSummarizeSession', async () => {
    const invokeSummarizeSession = vi.fn().mockResolvedValue(undefined);
    const { service } = makeService({
      invokeSummarizeSession,
      session: { id: 'session1', summaryAt: undefined },
      totalQuests: SUMMARIZATION_CONFIG.earlyMilestoneQuestCount,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).maybeSummarizeAfterImage('session1', 'requester-1', silentLogger);
    // The image requester pays, even on a session they only share.
    expect(invokeSummarizeSession).toHaveBeenCalledWith('session1', 'earlyMilestone', 'requester-1');
  });

  it('skips with a debug log when the session lookup misses', async () => {
    const invokeSummarizeSession = vi.fn().mockResolvedValue(undefined);
    const debug = vi.fn();
    const logger = { ...silentLogger, debug } as unknown as Logger;
    const { service } = makeService({ invokeSummarizeSession, session: null });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).maybeSummarizeAfterImage('missing-session', 'requester-1', logger);
    expect(invokeSummarizeSession).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('missing-session'));
  });

  it('does NOT invoke the callback when no summarization trigger is met', async () => {
    const invokeSummarizeSession = vi.fn().mockResolvedValue(undefined);
    const { service } = makeService({
      invokeSummarizeSession,
      session: { id: 'session1', summaryAt: undefined },
      totalQuests: SUMMARIZATION_CONFIG.earlyMilestoneQuestCount - 1,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).maybeSummarizeAfterImage('session1', 'requester-1', silentLogger);
    expect(invokeSummarizeSession).not.toHaveBeenCalled();
  });
});

describe('ImageGenerationService.selectInputImage', () => {
  type FakeFile = { id: string; filePath: string; mimeType: string; moderationStatus: string };
  const cleanImage = (id: string): FakeFile => ({
    id,
    filePath: `fab/${id}.png`,
    mimeType: 'image/png',
    moderationStatus: 'clean',
  });

  const makeService = (opts: { fabFilesById?: Record<string, FakeFile>; recentMessages?: unknown[] }) => {
    // Access-scoped lookup: the mock returns only the ids configured as accessible in
    // fabFilesById, mirroring the repo dropping ids the caller cannot access.
    const findAccessibleInIds = vi.fn(async (ids: string[]) =>
      (ids || []).map(id => opts.fabFilesById?.[id]).filter(Boolean)
    );
    const getMostRecentChatHistory = vi.fn(async () => opts.recentMessages ?? []);
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: { fabFiles: { findAccessibleInIds }, quests: { getMostRecentChatHistory } },
    } as any);
    return { service, findAccessibleInIds, getMostRecentChatHistory };
  };

  const select = (
    service: ImageGenerationService,
    args: {
      model: string;
      supportsImageVariation: boolean;
      intent?: 'fresh' | 'continuation';
      fabFileIds?: string[];
      referenceImageFabFileIds?: string[];
      userId?: string;
      userGroups?: string[];
    }
  ) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).selectInputImage({
      sessionId: 's1',
      fabFileIds: args.fabFileIds ?? [],
      referenceImageFabFileIds: args.referenceImageFabFileIds,
      userId: args.userId ?? 'u1',
      userGroups: args.userGroups,
      model: args.model,
      modelInfo: { supportsImageVariation: args.supportsImageVariation } as ModelInfo,
      intent: args.intent ?? 'fresh',
      logger: silentLogger,
    });

  it('resolves a Kontext input image from a user attachment earlier in the notebook (the bug)', async () => {
    // No workbench upload; the image the user attached to a prior message must be found so
    // Kontext (a required-input model) does not falsely report "no input image".
    const { service, findAccessibleInIds } = makeService({
      fabFilesById: { f1: cleanImage('f1') },
      recentMessages: [{ id: 'm1', type: 'message', timestamp: new Date(0), fabFileIds: ['f1'] }],
    });

    const result = await select(service, {
      model: ImageModels.FLUX_KONTEXT_PRO,
      supportsImageVariation: true,
      userId: 'u1',
      userGroups: ['g1'],
    });

    expect(result.fileImage?.id).toBe('f1');
    expect(result.imageSource).toBe('notebook_attachment');
    // Pin the SECOND (message-history) call site independently of the workbench call: the
    // notebook-attachment lookup must also run as the caller, with the same lakeAccess arg, so a
    // regression that drops the principal here can no longer be masked by the workbench call
    // satisfying a shared toHaveBeenCalledWith. Workbench call is #1 (empty ids), history is #2.
    expect(findAccessibleInIds).toHaveBeenNthCalledWith(2, ['f1'], { userId: 'u1', userGroups: ['g1'] }, undefined);
  });

  it('returns no image for Kontext when the notebook has none (downstream throws the guidance error)', async () => {
    const { service } = makeService({ recentMessages: [] });
    const result = await select(service, {
      model: ImageModels.FLUX_KONTEXT_PRO,
      supportsImageVariation: true,
    });
    expect(result.fileImage).toBeUndefined();
  });

  it("drops a workbench attachment for a 'none' model so it is never sent to the provider", async () => {
    const { service } = makeService({ fabFilesById: { w1: cleanImage('w1') } });
    const result = await select(service, {
      model: ImageModels.DALL_E_2, // not required, no variation support -> 'none'
      supportsImageVariation: false,
      fabFileIds: ['w1'],
    });
    expect(result.fileImage).toBeUndefined();
  });

  it('carries a prior generated image forward for an optional model on a continuation', async () => {
    const { service } = makeService({
      recentMessages: [{ id: 'm1', type: 'message', timestamp: new Date(0), images: ['gen/img1.png'] }],
    });
    const result = await select(service, {
      model: ImageModels.GPT_IMAGE_2,
      supportsImageVariation: true,
      intent: 'continuation',
    });
    expect(result.fileImage?.filePath).toBe('gen/img1.png');
    expect(result.imageSource).toBe('message_history');
  });

  it('does NOT carry a notebook image forward for an optional model on a fresh prompt', async () => {
    const { service } = makeService({
      fabFilesById: { f1: cleanImage('f1') },
      recentMessages: [{ id: 'm1', type: 'message', timestamp: new Date(0), fabFileIds: ['f1'] }],
    });
    const result = await select(service, {
      model: ImageModels.GPT_IMAGE_2,
      supportsImageVariation: true,
      intent: 'fresh',
    });
    expect(result.fileImage).toBeUndefined();
  });

  it("denies another user's fabFileId - the scoped lookup drops it, so no image is selected", async () => {
    // The caller passes a workbench fabFileId that findAccessibleInIds does not return (not
    // owned by / shared with the caller). It must never be presigned or fed to the provider.
    const { service, findAccessibleInIds } = makeService({ fabFilesById: {} });
    const result = await select(service, {
      model: ImageModels.FLUX_KONTEXT_PRO,
      supportsImageVariation: true,
      fabFileIds: ['someone-elses-file'],
      userId: 'attacker',
      userGroups: ['g1'],
    });
    expect(result.fileImage).toBeUndefined();
    // Pin the workbench call exactly, third arg included: the scoped lookup runs as the caller
    // (never a widened principal) and threads the caller's lakeAccess (undefined here - no resolver
    // wired in this test), so the arm can never be silently dropped from the assertion.
    expect(findAccessibleInIds).toHaveBeenNthCalledWith(
      1,
      ['someone-elses-file'],
      { userId: 'attacker', userGroups: ['g1'] },
      undefined
    );
  });

  it('prefers the workbench upload over any notebook-context image', async () => {
    const { service } = makeService({
      fabFilesById: { w1: cleanImage('w1'), f1: cleanImage('f1') },
      recentMessages: [{ id: 'm1', type: 'message', timestamp: new Date(0), fabFileIds: ['f1'] }],
    });
    const result = await select(service, {
      model: ImageModels.FLUX_KONTEXT_PRO,
      supportsImageVariation: true,
      fabFileIds: ['w1'],
    });
    expect(result.fileImage?.id).toBe('w1');
    expect(result.imageSource).toBe('workbench');
  });

  it('skips error turns and unserveable attachments when scanning notebook history', async () => {
    const { service } = makeService({
      fabFilesById: {
        pending: { id: 'pending', filePath: 'fab/pending.png', mimeType: 'image/png', moderationStatus: 'pending' },
        good: cleanImage('good'),
      },
      recentMessages: [
        { id: 'm1', type: 'error', timestamp: new Date(2), images: ['gen/err.png'] },
        { id: 'm2', type: 'message', timestamp: new Date(1), fabFileIds: ['pending'] },
        { id: 'm3', type: 'message', timestamp: new Date(0), fabFileIds: ['good'] },
      ],
    });
    const result = await select(service, {
      model: ImageModels.FLUX_KONTEXT_PRO,
      supportsImageVariation: true,
    });
    expect(result.fileImage?.id).toBe('good');
    expect(result.imageSource).toBe('notebook_attachment');
  });
});

describe('ImageGenerationService.selectInputImage reference images (#2744)', () => {
  type FakeFile = { id: string; filePath: string; mimeType: string; moderationStatus: string };
  const cleanImage = (id: string): FakeFile => ({
    id,
    filePath: `fab/${id}.png`,
    mimeType: 'image/png',
    moderationStatus: 'clean',
  });

  const makeService = (fabFilesById: Record<string, Partial<FakeFile>>) => {
    const findAccessibleInIds = vi.fn(async (ids: string[]) =>
      (ids || []).map(id => fabFilesById?.[id]).filter(Boolean)
    );
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: { fabFiles: { findAccessibleInIds }, quests: { getMostRecentChatHistory: vi.fn(async () => []) } },
    } as any);
    return { service, findAccessibleInIds };
  };

  const select = (
    service: ImageGenerationService,
    args: { model: string; fabFileIds?: string[]; referenceImageFabFileIds?: string[] }
  ) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).selectInputImage({
      sessionId: 's1',
      fabFileIds: args.fabFileIds ?? [],
      referenceImageFabFileIds: args.referenceImageFabFileIds,
      userId: 'u1',
      userGroups: ['g1'],
      model: args.model,
      modelInfo: { supportsImageVariation: true } as ModelInfo,
      intent: 'fresh',
      logger: silentLogger,
    });

  it('returns anchors in the order the caller listed them, not the repo order', async () => {
    // The repo returns whatever Mongo hands back; order is the caller's contract because
    // OpenAI binds a mask to element 0 and reads the rest positionally.
    const { service } = makeService({ a: cleanImage('a'), b: cleanImage('b'), c: cleanImage('c') });

    const result = await select(service, {
      model: ImageModels.GPT_IMAGE_2,
      referenceImageFabFileIds: ['c', 'a', 'b'],
    });

    expect(result.referenceImages.map((f: FakeFile) => f.id)).toEqual(['c', 'a', 'b']);
  });

  it("looks anchors up as the caller, so another user's file is never presigned", async () => {
    const { service, findAccessibleInIds } = makeService({ a: cleanImage('a') });

    await select(service, { model: ImageModels.GPT_IMAGE_2, referenceImageFabFileIds: ['a'] });

    expect(findAccessibleInIds).toHaveBeenCalledWith(['a'], { userId: 'u1', userGroups: ['g1'] }, undefined);
  });

  it('rejects an anchor the caller cannot access rather than silently rendering fewer', async () => {
    // Silently dropping would bill for an image the user did not describe, with nothing in
    // the response explaining why it looks wrong.
    const { service } = makeService({ a: cleanImage('a') });

    await expect(
      select(service, { model: ImageModels.GPT_IMAGE_2, referenceImageFabFileIds: ['a', 'nope'] })
    ).rejects.toThrow(/nope/);
  });

  it('rejects an anchor that is held or blocked by moderation', async () => {
    const { service } = makeService({ a: { ...cleanImage('a'), moderationStatus: 'blocked' } });

    await expect(select(service, { model: ImageModels.GPT_IMAGE_2, referenceImageFabFileIds: ['a'] })).rejects.toThrow(
      /moderation/
    );
  });

  it('rejects a non-image anchor', async () => {
    const { service } = makeService({ a: { ...cleanImage('a'), mimeType: 'application/pdf' } });

    await expect(select(service, { model: ImageModels.GPT_IMAGE_2, referenceImageFabFileIds: ['a'] })).rejects.toThrow(
      /not an image/
    );
  });

  it('rejects more anchors than the cap, which is what bounds the unbilled input cost', async () => {
    const { service } = makeService({});
    const tooMany = Array.from({ length: MAX_REFERENCE_IMAGES + 1 }, (_, i) => `f${i}`);

    await expect(
      select(service, { model: ImageModels.GPT_IMAGE_2, referenceImageFabFileIds: tooMany })
    ).rejects.toThrow(/At most/);
  });

  it('drops anchors for an unsupported model instead of failing the render', async () => {
    // Legacy BFL models have no multi-reference input.
    const { service, findAccessibleInIds } = makeService({ a: cleanImage('a') });

    const result = await select(service, {
      model: ImageModels.FLUX_PRO_1_1,
      referenceImageFabFileIds: ['a'],
    });

    expect(result.referenceImages).toEqual([]);
    expect(findAccessibleInIds).not.toHaveBeenCalledWith(['a'], expect.anything(), expect.anything());
  });

  it('collapses a repeated anchor id instead of paying for the same image twice', async () => {
    // OpenAI bills input tokens per image in the array, and a repeat teaches the model
    // nothing new - so a duplicate is pure cost plus a wasted slot against the cap.
    const { service, findAccessibleInIds } = makeService({ a: cleanImage('a'), b: cleanImage('b') });

    const result = await select(service, {
      model: ImageModels.GPT_IMAGE_2,
      referenceImageFabFileIds: ['a', 'b', 'a'],
    });

    // First occurrence wins, so de-duplication cannot reorder what the caller asked for.
    expect(result.referenceImages.map((f: FakeFile) => f.id)).toEqual(['a', 'b']);
    expect(findAccessibleInIds).toHaveBeenCalledWith(['a', 'b'], expect.anything(), undefined);
  });

  it('counts the cap against unique ids, not raw array slots', async () => {
    const { service } = makeService(
      Object.fromEntries(Array.from({ length: MAX_REFERENCE_IMAGES }, (_, i) => [`f${i}`, cleanImage(`f${i}`)]))
    );
    const ids = Array.from({ length: MAX_REFERENCE_IMAGES }, (_, i) => `f${i}`);

    const result = await select(service, {
      model: ImageModels.GPT_IMAGE_2,
      // One over the cap by raw length, exactly at it once de-duplicated.
      referenceImageFabFileIds: [...ids, ids[0]],
    });

    expect(result.referenceImages).toHaveLength(MAX_REFERENCE_IMAGES);
  });

  it.each([ImageModels.FLUX_2_PRO, ImageModels.FLUX_3_IMAGE])(
    'uses all %s workbench images and deduplicates an explicit primary reference',
    async model => {
      const { service } = makeService({ a: cleanImage('a'), b: cleanImage('b') });
      const result = await select(service, {
        model,
        fabFileIds: ['a', 'b'],
        referenceImageFabFileIds: ['a', 'b'],
      });
      expect(result.fileImage.id).toBe('a');
      expect(result.referenceImages.map((file: FakeFile) => file.id)).toEqual(['b']);
    }
  );

  it('counts the primary against the FLUX 3 input limit of ten', async () => {
    const ids = Array.from({ length: 11 }, (_, index) => `ref-${index}`);
    const { service } = makeService(Object.fromEntries(ids.map(id => [id, cleanImage(id)])));
    await expect(
      select(service, {
        model: ImageModels.FLUX_3_IMAGE_KLEIN,
        fabFileIds: [ids[0]],
        referenceImageFabFileIds: ids.slice(1),
      })
    ).rejects.toThrow(/At most 10 input images/);
  });

  it.each([ImageModels.FLUX_2_PRO, ImageModels.FLUX_3_IMAGE])(
    'preserves %s attachment order when the database returns files in reverse order',
    async model => {
      const files = { a: cleanImage('a'), b: cleanImage('b'), c: cleanImage('c') };
      const { service, findAccessibleInIds } = makeService(files);
      findAccessibleInIds.mockImplementation(async ids => ids.map(id => files[id as keyof typeof files]).reverse());
      const result = await select(service, { model, fabFileIds: ['c', 'a', 'b'] });
      expect(result.fileImage.id).toBe('c');
      expect(result.referenceImages.map((file: FakeFile) => file.id)).toEqual(['a', 'b']);
    }
  );

  it('keeps FLUX 3 references in caller order behind the primary when the database reverses them', async () => {
    const files = { p: cleanImage('p'), a: cleanImage('a'), b: cleanImage('b'), c: cleanImage('c') };
    const { service, findAccessibleInIds } = makeService(files);
    findAccessibleInIds.mockImplementation(async ids => ids.map(id => files[id as keyof typeof files]).reverse());
    const result = await select(service, {
      model: ImageModels.FLUX_3_IMAGE,
      fabFileIds: ['p'],
      referenceImageFabFileIds: ['c', 'a', 'b'],
    });
    expect(result.fileImage.id).toBe('p');
    expect(result.referenceImages.map((file: FakeFile) => file.id)).toEqual(['c', 'a', 'b']);
  });

  it('counts the primary against the FLUX.2 Klein input limit', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const { service } = makeService(Object.fromEntries(ids.map(id => [id, cleanImage(id)])));
    await expect(
      select(service, {
        model: ImageModels.FLUX_2_KLEIN_4B,
        fabFileIds: ['a'],
        referenceImageFabFileIds: ids.slice(1),
      })
    ).rejects.toThrow(/At most 4 input images/);
  });

  it('makes no extra lookup when no anchors are requested', async () => {
    const { service, findAccessibleInIds } = makeService({});

    const result = await select(service, { model: ImageModels.GPT_IMAGE_2 });

    expect(result.referenceImages).toEqual([]);
    // One call only: the workbench lookup. An unconditional second call would add a DB
    // roundtrip to every image generation.
    expect(findAccessibleInIds).toHaveBeenCalledTimes(1);
  });
});

describe('ImageGenerationService.invoke (image-parameter passthrough)', () => {
  // Regression: safety_tolerance, prompt_upsampling, seed, and output_format were undeclared on
  // GenerateImageIvokeParamsSchema, so Zod stripped them from parsedBody before `...rest` ever
  // reached the queue payload - the user's chosen values were silently replaced by schema defaults.
  const makeInvokeService = (startImageGenerationProcess: ReturnType<typeof vi.fn>) => {
    const findById = vi.fn(async () => ({ id: 'session1' }) as ISessionDocument);
    const create = vi.fn(async (input: any) => ({ id: 'quest1', ...input }));
    const update = vi.fn(async () => undefined);
    const getMostRecentChatHistory = vi.fn(async () => []);
    const questsFindById = vi.fn(async () => ({ id: 'quest1', sessionId: 'session1' }) as any);
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        sessions: { findById },
        quests: { create, update, getMostRecentChatHistory, findById: questsFindById },
      },
      startImageGenerationProcess,
    } as any);
    return { service, create, update };
  };

  it("leaves a retried message's files and their sender alone", async () => {
    const { service, create, update } = makeInvokeService(vi.fn(async () => undefined));

    await service.invoke({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        prompt: 'a cat',
        model: ImageModels.FLUX_PRO_1_1,
        fabFileIds: [],
        attachmentsSentBy: 'user1',
      } as never,
      userId: 'user1',
    });

    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalled();
    for (const [data] of update.mock.calls as unknown as [Record<string, unknown>][]) {
      expect(data).not.toHaveProperty('attachmentsSentBy');
      expect(data).not.toHaveProperty('fabFileIds');
    }
  });

  it('forwards the user-set safety_tolerance, prompt_upsampling, seed, and output_format to the queue payload', async () => {
    const startImageGenerationProcess = vi.fn(async () => undefined);
    const { service } = makeInvokeService(startImageGenerationProcess);

    await service.invoke({
      body: {
        sessionId: 'session1',
        prompt: 'a cat',
        model: ImageModels.FLUX_PRO_1_1,
        fabFileIds: [],
        safety_tolerance: 1,
        prompt_upsampling: true,
        seed: 42,
        output_format: 'jpeg',
      } as any,
      userId: 'user1',
    });

    expect(startImageGenerationProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        safety_tolerance: 1,
        prompt_upsampling: true,
        seed: 42,
        output_format: 'jpeg',
      })
    );
  });

  it('drops a null seed/output_format from promptMeta.parameters instead of persisting null (breaks /api/feedback otherwise)', async () => {
    const startImageGenerationProcess = vi.fn(async () => undefined);
    const { service, create } = makeInvokeService(startImageGenerationProcess);

    await service.invoke({
      body: {
        sessionId: 'session1',
        prompt: 'a cat',
        model: ImageModels.FLUX_PRO_1_1,
        fabFileIds: [],
        seed: null,
        output_format: null,
      } as any,
      userId: 'user1',
    });

    const questInput = create.mock.calls[0][0];
    expect(questInput.promptMeta.model.parameters).not.toHaveProperty('seed');
    expect(questInput.promptMeta.model.parameters).not.toHaveProperty('output_format');
  });

  it('omits output_format from promptMeta.parameters for flux-3-image, which picks its own format', async () => {
    const startImageGenerationProcess = vi.fn(async () => undefined);
    const { service, create } = makeInvokeService(startImageGenerationProcess);

    await service.invoke({
      body: {
        sessionId: 'session1',
        prompt: 'a cat',
        model: ImageModels.FLUX_3_IMAGE,
        fabFileIds: [],
        output_format: 'png',
      } as any,
      userId: 'user1',
    });

    const questInput = create.mock.calls[0][0];
    expect(questInput.promptMeta.model.parameters).not.toHaveProperty('output_format');
  });

  it.each([ImageModels.GPT_IMAGE_2, ImageModels.FLUX_PRO_ULTRA, ImageModels.GEMINI_2_5_FLASH_IMAGE])(
    'rejects a transparent background on %s with a 400 instead of stepping down',
    async model => {
      const startImageGenerationProcess = vi.fn(async () => undefined);
      const { service, create } = makeInvokeService(startImageGenerationProcess);

      await expect(
        service.invoke({
          body: imageBody(model, { background: 'transparent' }),
          userId: 'user1',
        })
      ).rejects.toThrow(BadRequestError);
      expect(create).not.toHaveBeenCalled();
      expect(startImageGenerationProcess).not.toHaveBeenCalled();
    }
  );

  it.each([ImageModels.GPT_IMAGE_1_5, ImageModels.GPT_IMAGE_2_5_FLARE])(
    'keeps %s and its transparent background',
    async model => {
      const startImageGenerationProcess = vi.fn(async () => undefined);
      const { service, create } = makeInvokeService(startImageGenerationProcess);

      await service.invoke({
        body: imageBody(model, { background: 'transparent' }),
        userId: 'user1',
      });

      expect(startImageGenerationProcess).toHaveBeenCalledWith(
        expect.objectContaining({ model, background: 'transparent' })
      );
      expect(create.mock.calls[0][0].promptMeta.model.name).toBe(model);
    }
  );

  it('leaves a gpt-image-2 request without a transparent background on gpt-image-2', async () => {
    const startImageGenerationProcess = vi.fn(async () => undefined);
    const { service, create } = makeInvokeService(startImageGenerationProcess);

    await service.invoke({
      body: imageBody(ImageModels.GPT_IMAGE_2),
      userId: 'user1',
    });

    expect(create.mock.calls[0][0].promptMeta.model.name).toBe(ImageModels.GPT_IMAGE_2);
  });
});

describe('ImageGenerationService.process (Gemini provider-dispatch parameter passthrough)', () => {
  // process() passes safety_tolerance/prompt_upsampling/seed/output_format straight through to
  // geminiService.generate() - GeminiImageService.buildGenerationConfig() is the single place
  // that refuses to forward prompt_upsampling/seed to Google's API (see its own test suite),
  // since Google rejects the mere PRESENCE of those two fields. This test just confirms process()
  // isn't dropping anything before it gets there.
  const geminiModelInfo = {
    id: ImageModels.GEMINI_2_5_FLASH_IMAGE,
    type: 'image',
    name: ImageModels.GEMINI_2_5_FLASH_IMAGE,
    backend: ModelBackend.Gemini,
    contextWindow: 10000,
    max_tokens: 10000,
    supportsImageVariation: false,
    pricing: { 1: { input: 0, output: 0 } },
  } as unknown as ModelInfo;

  const makeProcessService = () => {
    const quest = { id: 'quest1', sessionId: 'session1', status: undefined as string | undefined };
    const findById = vi.fn(async () => quest as any);
    const update = vi.fn(async () => undefined);
    const updateMany = vi.fn(async () => undefined);
    const findAccessibleInIds = vi.fn(async () => []);
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        quests: { findById, update, updateMany },
        users: { findById: vi.fn(async () => ({ id: 'user1', currentCredits: 1_000_000 })) },
        organizations: { findById: vi.fn(async () => null) },
        fabFiles: { findAccessibleInIds },
      },
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: {} as any,
      fabFileStorage: {} as any,
      wsHttpsUrl: 'https://ws.example.com',
    } as any);
    return service;
  };

  it('forwards safety_tolerance, prompt_upsampling, seed, and output_format to GeminiImageService.generate', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiGenerate.mockReset();
    mockGeminiGenerate.mockResolvedValue([]); // empty images short-circuits storage/moderation below

    const service = makeProcessService();

    await service.process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'a red bicycle',
        model: ImageModels.GEMINI_2_5_FLASH_IMAGE,
        seed: 42,
        prompt_upsampling: true,
        safety_tolerance: 1,
        output_format: 'jpeg',
      } as any,
      logger: silentLogger,
    });

    expect(mockGeminiGenerate).toHaveBeenCalledWith(
      'a red bicycle',
      expect.objectContaining({
        seed: 42,
        prompt_upsampling: true,
        output_format: 'jpeg',
      })
    );
  });
});

describe('ImageGenerationService.process (Gemini edit-path model passthrough)', () => {
  // Regression: process()'s Gemini edit branch (fired on any continuation/edit turn - a workbench
  // image or carried-forward prior image) never passed `model` to geminiService.edit(), so it
  // silently ran on GeminiImageService's hardcoded default (GEMINI_2_5_FLASH_IMAGE) regardless of
  // which Gemini model the user actually selected. The sibling generate() call (fresh, no input
  // image) already passed model correctly - this only affected the edit path.
  const geminiModelInfo = {
    id: ImageModels.GEMINI_3_PRO_IMAGE,
    type: 'image',
    name: ImageModels.GEMINI_3_PRO_IMAGE,
    backend: ModelBackend.Gemini,
    contextWindow: 10000,
    max_tokens: 10000,
    supportsImageVariation: true,
    pricing: { 1: { input: 0, output: 0 } },
  } as unknown as ModelInfo;

  const makeEditService = () => {
    const quest = { id: 'quest1', sessionId: 'session1', status: undefined as string | undefined };
    const findById = vi.fn(async () => quest as any);
    const update = vi.fn(async () => undefined);
    const updateMany = vi.fn(async () => undefined);
    const findAccessibleInIds = vi.fn(async () => [
      { id: 'f1', filePath: 'data:image/png;base64,AAAA', mimeType: 'image/png', moderationStatus: 'clean' },
    ]);
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        quests: { findById, update, updateMany },
        users: { findById: vi.fn(async () => ({ id: 'user1', currentCredits: 1_000_000 })) },
        organizations: { findById: vi.fn(async () => null) },
        fabFiles: { findAccessibleInIds },
      },
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: { upload: vi.fn().mockResolvedValue('generated/output.png') } as any,
      fabFileStorage: { getSignedUrl: vi.fn(async (path: string) => path) } as any,
      wsHttpsUrl: 'https://ws.example.com',
    } as any);
    return service;
  };

  it('forwards the selected model to GeminiImageService.edit on a continuation/edit turn', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    mockGeminiEdit.mockResolvedValue({ type: 'success', dataUrl: 'data:image/png;base64,RESULT' });

    const service = makeEditService();

    await service.process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'make it blue',
        model: ImageModels.GEMINI_3_PRO_IMAGE,
        fabFileIds: ['f1'],
        intent: 'continuation',
      } as any,
      logger: silentLogger,
    });

    expect(mockGeminiEdit).toHaveBeenCalledWith(
      expect.any(String),
      'make it blue',
      expect.objectContaining({ model: ImageModels.GEMINI_3_PRO_IMAGE })
    );
  });
});

describe('ImageGenerationService.process (prompt truncation)', () => {
  // Regression: a catalog row reporting max_tokens: 0 made every prompt look over-cap, and the
  // truncation branch stringified the token id array - so the provider was asked to draw
  // "64 2579 24149" and dutifully rendered those numbers instead of an apple.
  const imageModelInfo = (max_tokens: number) =>
    ({
      id: ImageModels.GEMINI_2_5_FLASH_IMAGE,
      type: 'image',
      name: ImageModels.GEMINI_2_5_FLASH_IMAGE,
      backend: ModelBackend.Gemini,
      contextWindow: 10000,
      max_tokens,
      supportsImageVariation: false,
      pricing: { 1: { input: 0, output: 0 } },
    }) as unknown as ModelInfo;

  const runWithCap = async (max_tokens: number, prompt: string) => {
    vi.mocked(getAvailableModels).mockResolvedValue([imageModelInfo(max_tokens)]);
    mockGeminiGenerate.mockReset();
    mockGeminiGenerate.mockResolvedValue([]);

    const quest = { id: 'quest1', sessionId: 'session1', status: undefined as string | undefined };
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        quests: { findById: vi.fn(async () => quest as any), update: vi.fn(), updateMany: vi.fn() },
        users: { findById: vi.fn(async () => ({ id: 'user1', currentCredits: 1_000_000 })) },
        organizations: { findById: vi.fn(async () => null) },
        fabFiles: { findAccessibleInIds: vi.fn(async () => []) },
      },
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: {} as any,
      fabFileStorage: {} as any,
      wsHttpsUrl: 'https://ws.example.com',
    } as any);

    await service.process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt,
        model: ImageModels.GEMINI_2_5_FLASH_IMAGE,
      } as any,
      logger: silentLogger,
    });

    return mockGeminiGenerate.mock.calls[0][0] as string;
  };

  it('sends a short prompt verbatim when the catalog row reports max_tokens: 0', async () => {
    expect(await runWithCap(0, 'a red apple')).toBe('a red apple');
  });

  it('sends a short prompt verbatim under a sane cap', async () => {
    expect(await runWithCap(10000, 'a red apple')).toBe('a red apple');
  });

  it('sends real text, not token ids, when a genuinely long prompt is trimmed', async () => {
    const sent = await runWithCap(10000, 'a red apple on a wooden table '.repeat(2000));
    expect(sent).toContain('a red apple');
    // The old code emitted a space-separated list of token ids.
    expect(sent).not.toMatch(/(^|\s)\d+(\s|$)/);
  });
});

describe('ImageGenerationService.process (usage event on a charged generation)', () => {
  const PNG_DATA_URL = 'data:image/png;base64,AAAA';
  const primaryImage = {
    id: 'primary',
    filePath: 'fab/primary.png',
    mimeType: 'image/png',
    moderationStatus: 'clean',
  };
  const gptImageModelInfo = {
    id: ImageModels.GPT_IMAGE_2,
    type: 'image',
    name: ImageModels.GPT_IMAGE_2,
    backend: ModelBackend.OpenAI,
    contextWindow: 10000,
    max_tokens: 10000,
    supportsImageVariation: true,
    pricing: { 1: { input: 0, output: 0 } },
  } as unknown as ModelInfo;
  const geminiModelInfo = {
    id: ImageModels.GEMINI_2_5_FLASH_IMAGE,
    type: 'image',
    name: ImageModels.GEMINI_2_5_FLASH_IMAGE,
    backend: ModelBackend.Gemini,
    contextWindow: 10000,
    max_tokens: 10000,
    supportsImageVariation: false,
    pricing: { 1: { input: 0, output: 0 } },
  } as unknown as ModelInfo;

  const runCharged = async (
    record?: ReturnType<typeof vi.fn>,
    {
      model = ImageModels.GEMINI_2_5_FLASH_IMAGE,
      n,
      recentMessages = [],
      fabFileIds,
      useRealCreditValidator = false,
      organizationId,
      validatedCost = { requiredCredits: 40, usdCost: 0.02 },
      settledCredits,
      apiKeyId,
    }: {
      apiKeyId?: string;
      model?: ImageModels;
      n?: number;
      recentMessages?: unknown[];
      fabFileIds?: string[];
      useRealCreditValidator?: boolean;
      organizationId?: string | null;
      validatedCost?: { requiredCredits: number; usdCost: number };
      settledCredits?: number;
    } = {}
  ) => {
    const quest = { id: 'quest1', sessionId: 'session1', status: undefined as string | undefined } as any;
    const creditHolds = makeCreditHolds();
    if (settledCredits !== undefined) creditHolds.settle.mockResolvedValueOnce(settledCredits);
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      creditHolds,
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        quests: {
          findById: vi.fn(async () => quest),
          update: vi.fn(),
          updateMany: vi.fn(),
          getMostRecentChatHistory: vi.fn(async () => recentMessages),
        },
        users: { findById: vi.fn(async () => ({ id: 'user1', currentCredits: 1_000_000 })) },
        organizations: { findById: vi.fn(async (id: string) => ({ id })) },
        fabFiles: {
          findAccessibleInIds: vi.fn(async () => (fabFileIds?.includes(primaryImage.id) ? [primaryImage] : [])),
        },
        creditTransactions: { create: vi.fn() },
        ...(record ? { usageEvents: { record } } : {}),
      },
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: {
        upload: vi.fn().mockResolvedValue('generated/output.png'),
        getSignedUrl: vi.fn().mockResolvedValue(PNG_DATA_URL),
      } as any,
      fabFileStorage: { getSignedUrl: vi.fn().mockResolvedValue(PNG_DATA_URL) } as any,
      wsHttpsUrl: 'https://ws.example.com',
    } as any);
    if (!useRealCreditValidator) {
      (service as any).estimateCredits = vi.fn(() => validatedCost);
    }

    await service.process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'a red bicycle',
        model,
        ...(n === undefined ? {} : { n }),
        fabFileIds,
        ...(organizationId === undefined ? {} : { organizationId }),
        ...(apiKeyId === undefined ? {} : { apiKeyId }),
      } as any,
      logger: silentLogger,
    });
    return Object.assign(quest, { creditHolds });
  };

  beforeEach(() => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    vi.mocked(getSettingsValue).mockImplementation(((name: string) => name === 'enforceCredits' || undefined) as never);
    vi.mocked(silentLogger.warn).mockClear();
    mockGeminiGenerate.mockReset();
    mockGeminiGenerate.mockResolvedValue(['data:image/png;base64,AAAA']);
  });

  afterEach(async () => {
    const actual = await vi.importActual<typeof import('@bike4mind/utils')>('@bike4mind/utils');
    vi.mocked(getSettingsValue).mockImplementation(actual.getSettingsValue);
  });

  it('records native Images aggregate usage once for a real OpenAI batch without changing financials', async () => {
    imageUsageWire.enabled = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const expected = 'https://api.openai.com/v1/images/generations';
        if (url !== expected) throw new Error('External network disabled in image usage tests');
        return new Response(JSON.stringify(await imageUsageWire.generate()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      })
    );
    imageUsageWire.generate.mockResolvedValue({
      data: [{ b64_json: 'AAAA' }, { b64_json: 'AAAA' }],
      usage: { input_tokens: 7, output_tokens: 12, total_tokens: 19 },
    });
    vi.mocked(getAvailableModels).mockResolvedValue([gptImageModelInfo]);
    vi.mocked(getEffectiveLLMApiKeys).mockResolvedValueOnce({ openai: 'test-key' } as never);
    const record = vi.fn().mockResolvedValue(null);
    try {
      const quest = await runCharged(record, { model: ImageModels.GPT_IMAGE_2, n: 2 });
      expect(record.mock.calls, JSON.stringify(quest)).toHaveLength(1);
      expect(record.mock.calls[0][0]).toMatchObject({
        imageProviderUsage: {
          api: 'images',
          method: 'generate',
          input: { status: 'reported', value: 7 },
          output: { status: 'reported', value: 12 },
        },
        units: 2,
        costUsd: 0.02,
        outputTokens: 0,
        cacheWriteTokens: 0,
      });
      expect(imageUsageWire.generate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(record.mock.calls[0][0].imageProviderUsage)).not.toContain('AAAA');
    } finally {
      imageUsageWire.enabled = false;
      vi.unstubAllGlobals();
    }
  });

  it('has landed the usage event by the time process() returns', async () => {
    let landed = false;
    // Settles on a later macrotask, so an unawaited write is still pending when process() resolves.
    const record = vi.fn(
      () =>
        new Promise<void>(resolve =>
          setTimeout(() => {
            landed = true;
            resolve();
          }, 0)
        )
    );

    const quest = await runCharged(record);

    expect(quest.status).toBe('done');
    expect(quest.creditHolds.settle).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'quest1', feature: 'image_generation', creditsCharged: 40 })
    );
    expect(landed).toBe(true);
  });

  it('records the confirmed charge, not the draw, when settle confirms less (the sweep already refunded)', async () => {
    const record = vi.fn(async () => undefined);

    const quest = await runCharged(record, { settledCredits: 0 });

    expect(quest.status).toBe('done');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ creditsCharged: 0 }));
    expect(quest.creditHolds.release).not.toHaveBeenCalled();
  });

  it('moderates the prompt with the shared admin key, not an expired user OpenAI key', async () => {
    vi.mocked(getEffectiveLLMApiKeys).mockResolvedValueOnce({ gemini: 'gemini-key', openai: 'expired' } as never);
    vi.mocked(getSettingsValue).mockImplementation(((name: string) => {
      if (name === 'enforceCredits' || name === 'ModerationEnabled') return true;
      if (name === 'openaiDemoKey') return 'shared-key';
      return undefined;
    }) as never);
    const usedKeys: string[] = [];
    const checkPrompt = vi
      .spyOn(OpenaiModerationsService.prototype, 'checkPrompt')
      .mockImplementation(async function (this: { openai: { apiKey: string } }) {
        usedKeys.push(this.openai.apiKey);
      });

    try {
      const quest = await runCharged(vi.fn(async () => undefined));

      expect(quest.status).toBe('done');
      expect(checkPrompt).toHaveBeenCalledWith('a red bicycle');
      expect(usedKeys).toEqual(['shared-key']);
    } finally {
      checkPrompt.mockRestore();
    }
  });

  it('deducts the selected primary image input cost on a GPT generation', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([gptImageModelInfo]);
    const record = vi.fn(async () => undefined);

    const quest = await runCharged(record, {
      model: ImageModels.GPT_IMAGE_2,
      fabFileIds: [primaryImage.id],
      useRealCreditValidator: true,
    });
    const { requiredCredits, usdCost } = estimateImageCredits(gptImageModelInfo, 1, {
      model: ImageModels.GPT_IMAGE_2,
      quality: OMITTED_QUALITY_TIER,
      inputImageCount: 1,
    });
    // Draw 0.5 on the exact USD: the floor, or the round-up when the cost's fraction exceeds the draw.
    const raw = usdCost * CREDITS_PER_USD_COST;
    const expectedCredits = Math.floor(raw) + (0.5 < raw - Math.floor(raw) ? 1 : 0);

    expect(quest.status).toBe('done');
    expect(expectedCredits).toBeLessThanOrEqual(requiredCredits);
    expect(quest.creditsUsed).toBe(expectedCredits);
    expect(quest.creditHolds.settle).toHaveBeenCalledWith(
      expect.anything(),
      expectedCredits,
      expect.objectContaining({ model: ImageModels.GPT_IMAGE_2 }),
      expect.anything()
    );
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ creditsCharged: expectedCredits }));
  });

  it.each([
    [0.25, 41],
    [0.75, 40],
  ])('debits N or N+1 for a cost of N + 0.5 credits (draw %s -> %s)', async (draw, expected) => {
    settlementDraw.mockReturnValue(draw);
    const record = vi.fn(async () => undefined);

    const quest = await runCharged(record, {
      validatedCost: { requiredCredits: 41, usdCost: 40.5 / CREDITS_PER_USD_COST },
    });

    expect(quest.creditsUsed).toBe(expected);
    expect(quest.creditHolds.settle).toHaveBeenCalledWith(
      expect.anything(),
      expected,
      expect.objectContaining({ type: 'image_generation_usage', sessionId: 'session1', questId: 'quest1' }),
      expect.anything()
    );
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ creditsCharged: expected }));
  });

  it('records the authenticating API key carried on the job body', async () => {
    const quest = await runCharged(
      vi.fn(async () => undefined),
      { apiKeyId: 'key-1' }
    );

    expect(quest.creditHolds.settle).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      expect.objectContaining({ type: 'image_generation_usage', apiKeyId: 'key-1' }),
      expect.anything()
    );
  });

  it('settles 0 for a tiny cost (the whole hold is refunded), and the usage event still records the generation', async () => {
    settlementDraw.mockReturnValue(0.5);
    const record = vi.fn(async () => undefined);

    const quest = await runCharged(record, { validatedCost: { requiredCredits: 1, usdCost: 0.00001 } });

    expect(quest.status).toBe('done');
    expect(quest.creditsUsed).toBe(0);
    expect(quest.creditHolds.settle).toHaveBeenCalledWith(
      expect.anything(),
      0,
      expect.objectContaining({ type: 'image_generation_usage' }),
      expect.anything()
    );
    expect(quest.creditHolds.release).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'image_generation', creditsCharged: 0, costUsd: 0.00001 })
    );
  });

  it('records the billed image count as units when Kontext is asked for several', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([{ ...geminiModelInfo, id: ImageModels.FLUX_KONTEXT_PRO }]);
    mockKontextTransform.mockReset();
    mockKontextTransform.mockResolvedValue(PNG_DATA_URL);
    const record = vi.fn(async () => undefined);

    await runCharged(record, {
      model: ImageModels.FLUX_KONTEXT_PRO,
      n: 3,
      recentMessages: [{ id: 'm1', type: 'message', timestamp: new Date(0), images: ['generated/prior.png'] }],
    });

    expect(mockKontextTransform).toHaveBeenCalledTimes(1);

    expect(record).toHaveBeenCalledWith(expect.objectContaining({ model: ImageModels.FLUX_KONTEXT_PRO, units: 1 }));
  });

  it('charges the personal account (no organization) when organizationId is null, the organization otherwise', async () => {
    const record = vi.fn(async () => undefined);

    const personal = await runCharged(record, { organizationId: null });
    expect(personal.creditHolds.hold).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user1', organizationId: null, requiredCredits: 40 })
    );
    expect(personal.creditHolds.settle).toHaveBeenCalledWith(
      expect.anything(),
      40,
      expect.objectContaining({ type: 'image_generation_usage' }),
      expect.anything()
    );
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerId: 'user1', ownerType: CreditHolderType.User })
    );

    const organizational = await runCharged(record, { organizationId: 'org1' });
    expect(organizational.creditHolds.hold).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user1', organizationId: 'org1' })
    );
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerId: 'org1', ownerType: CreditHolderType.Organization })
    );
  });

  it('still completes the generation when the usage-event write fails', async () => {
    const record = vi.fn(async () => {
      throw new Error('usage store down');
    });

    const quest = await runCharged(record);

    expect(record).toHaveBeenCalledTimes(1);
    expect(quest.type).not.toBe('error');
    expect(quest.status).toBe('done');
    expect(silentLogger.warn).toHaveBeenCalledWith('Failed to record usage event', expect.any(Error));
  });

  it('completes a charged run when db.usageEvents is absent', async () => {
    const quest = await runCharged();

    expect(quest.status).toBe('done');
    expect(quest.type).not.toBe('error');
  });
});

describe('ImageGenerationService.estimateCredits input images', () => {
  const logger = { ...silentLogger, updateMetadata: vi.fn() } as unknown as Logger;
  const validate = (modelInfo: ModelInfo, n: number, input: Record<string, unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (new ImageGenerationService({ db: {} } as any) as any).estimateCredits(modelInfo, n, input, logger) as {
      requiredCredits: number;
      usdCost: number;
    };

  it('adds a GPT model input term once, not per output image, matching estimateImageCredits', () => {
    const modelInfo = { id: ImageModels.GPT_IMAGE_2 } as ModelInfo;
    const input = { model: ImageModels.GPT_IMAGE_2, quality: 'high', size: '1024x1024', inputImageCount: 2 };
    const calculator = new OpenAIImageCostCalculator();

    const held = validate(modelInfo, 3, input);

    expect(held.usdCost).toBeCloseTo(
      3 * calculator.getCost(input as never) + calculator.getInputImageCost(input as never),
      10
    );
    expect(held).toEqual(estimateImageCredits(modelInfo, 3, input as never));
  });

  it('holds the rounded-up cost: never below the exact credits the final debit draws on', () => {
    const modelInfo = { id: ImageModels.GPT_IMAGE_2 } as ModelInfo;
    const input = { model: ImageModels.GPT_IMAGE_2, quality: 'high', size: '1024x1024', inputImageCount: 2 };

    const held = validate(modelInfo, 3, input);

    expect(held.requiredCredits).toBe(usdToCredits(held.usdCost));
    expect(held.requiredCredits).toBeGreaterThanOrEqual(held.usdCost * CREDITS_PER_USD_COST);
  });

  it('adds no input term for a non-GPT model', () => {
    const modelInfo = { id: ImageModels.FLUX_PRO_1_1 } as ModelInfo;
    expect(validate(modelInfo, 1, { model: modelInfo.id, inputImageCount: 4 })).toMatchObject(
      validate(modelInfo, 1, { model: modelInfo.id })
    );
  });
});

describe('ImageGenerationService.estimateCredits (model dispatch)', () => {
  const logger = { ...silentLogger, updateMetadata: vi.fn() } as unknown as Logger;
  const validate = (modelInfo: ModelInfo, input: Record<string, unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (new ImageGenerationService({ db: {} } as any) as any).estimateCredits(modelInfo, 1, input, logger) as {
      requiredCredits: number;
      usdCost: number;
    };

  // The BFL branch used to enumerate the FLUX.1 ids, so a curated-but-newer model was accepted by
  // the render path and then rejected here with "Model not supported" at credit pre-flight.
  it.each([
    [ImageModels.FLUX_2_PRO, 0.03],
    [ImageModels.FLUX_2_KLEIN_4B, 0.014],
  ])('prices a %s generation at pre-flight instead of throwing', (model, usd) => {
    expect(validate({ id: model } as ModelInfo, { model })).toMatchObject({
      usdCost: usd,
      requiredCredits: usdToCredits(usd),
    });
  });

  it('leaves FLUX_PRO_FILL unpriced here, because it bills through the edit path', () => {
    expect(() => validate({ id: ImageModels.FLUX_PRO_FILL } as ModelInfo, {})).toThrow(/not supported/i);
  });
});

describe('ImageGenerationService.process (GPT-Image omitted-quality pin)', () => {
  // #3007: a GPT-Image request that names no tier used to reach OpenAI with no `quality` at
  // all, so OpenAI applied its own 'auto' and could render at high effort - while the single,
  // never-reconciled credit hold had already been taken at the medium price. process() now
  // forwards the tier it bills. These assert the dispatch half; the billing half (unchanged)
  // is pinned in OpenAIImageCostCalculator.test.ts.
  const gptImageModelInfo = {
    id: ImageModels.GPT_IMAGE_2,
    type: 'image',
    name: ImageModels.GPT_IMAGE_2,
    backend: ModelBackend.OpenAI,
    contextWindow: 10000,
    max_tokens: 10000,
    supportsImageVariation: false,
    pricing: { 1: { input: 0, output: 0 } },
  } as unknown as ModelInfo;

  const makeProcessService = () => {
    const quest = { id: 'quest1', sessionId: 'session1', status: undefined as string | undefined };
    return new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        quests: { findById: vi.fn(async () => quest as any), update: vi.fn(), updateMany: vi.fn() },
        users: { findById: vi.fn(async () => ({ id: 'user1', currentCredits: 1_000_000 })) },
        organizations: { findById: vi.fn(async () => null) },
        fabFiles: { findAccessibleInIds: vi.fn(async () => []) },
      },
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: {} as any,
      fabFileStorage: {} as any,
      wsHttpsUrl: 'https://ws.example.com',
    } as any);
  };

  const generateWith = async (quality?: string) => {
    vi.mocked(getAvailableModels).mockResolvedValue([gptImageModelInfo]);
    mockGeminiGenerate.mockReset();
    mockGeminiGenerate.mockResolvedValue([]); // empty images short-circuits storage/moderation

    await makeProcessService().process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'a red bicycle',
        model: ImageModels.GPT_IMAGE_2,
        size: '1024x1024',
        ...(quality ? { quality } : {}),
      } as any,
      logger: silentLogger,
    });

    return mockGeminiGenerate.mock.calls[0]?.[1];
  };

  it('forwards the billed tier when the request names no quality', async () => {
    expect(await generateWith()).toMatchObject({ quality: OMITTED_QUALITY_TIER });
  });

  it('bills and renders an omitted quality at the same tier', async () => {
    const omitted = await generateWith();
    const explicit = await generateWith(OMITTED_QUALITY_TIER);

    expect(omitted.quality).toBe(explicit.quality);
  });

  // 'auto' is the opt-in escape hatch the pin leaves open: it reaches OpenAI unresolved and is
  // priced at the ceiling (PR #2977). Pinning it here would silently downgrade that render.
  it('leaves an explicit "auto" unresolved for OpenAI to choose', async () => {
    expect(await generateWith('auto')).toMatchObject({ quality: 'auto' });
  });

  it.each(['low', 'high'])('leaves an explicit %s tier alone', async quality => {
    expect(await generateWith(quality)).toMatchObject({ quality });
  });
});

describe('ImageGenerationService.process (size normalization)', () => {
  type FakeFile = { id: string; filePath: string; mimeType: string; moderationStatus: string };
  const cleanFile = (id: string, mimeType = 'image/png'): FakeFile => ({
    id,
    filePath: `fab/${id}`,
    mimeType,
    moderationStatus: 'clean',
  });

  const makeProcessService = (files: FakeFile[] = [], recentMessages: unknown[] = []) => {
    const quest = { id: 'quest1', sessionId: 'session1', status: undefined as string | undefined };
    return new ImageGenerationService({
      assertModelAdmission: async () => {},
      creditHolds: makeCreditHolds(),
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        quests: {
          findById: vi.fn(async () => quest as any),
          update: vi.fn(),
          updateMany: vi.fn(),
          getMostRecentChatHistory: vi.fn(async () => recentMessages),
        },
        users: { findById: vi.fn(async () => ({ id: 'user1', currentCredits: 1_000_000 })) },
        organizations: { findById: vi.fn(async () => null) },
        fabFiles: { findAccessibleInIds: vi.fn(async (ids: string[]) => files.filter(f => ids.includes(f.id))) },
        creditTransactions: {},
      },
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: {
        getSignedUrl: vi.fn(async (key: string) => `data:image/png;base64,${Buffer.from(key).toString('base64')}`),
      } as any,
      fabFileStorage: {
        getSignedUrl: vi.fn(async (key: string) => `data:image/png;base64,${Buffer.from(key).toString('base64')}`),
      } as any,
      wsHttpsUrl: 'https://ws.example.com',
    } as any);
  };

  const generateWith = async (
    model: ImageModels,
    backend: ModelBackend,
    size?: string,
    bodyExtra: Record<string, unknown> = {},
    { files = [], recentMessages = [], supportsImageVariation = false } = {} as {
      files?: FakeFile[];
      recentMessages?: unknown[];
      supportsImageVariation?: boolean;
    }
  ) => {
    vi.mocked(getAvailableModels).mockResolvedValue([
      {
        id: model,
        type: 'image',
        name: model,
        backend,
        contextWindow: 10000,
        max_tokens: 10000,
        supportsImageVariation: supportsImageVariation,
        pricing: { 1: { input: 0, output: 0 } },
      } as unknown as ModelInfo,
    ]);
    mockGeminiGenerate.mockReset();
    mockGeminiGenerate.mockResolvedValue([]); // empty images short-circuits storage/moderation

    const service = makeProcessService(files, recentMessages);
    const estimateCredits = vi
      .spyOn(service as any, 'estimateCredits')
      .mockReturnValue({ requiredCredits: 0, usdCost: 0 });
    // One fresh map per request carries both the credit gate and moderation.
    vi.mocked(getSettingsMap).mockResolvedValueOnce({ enforceCredits: 'true' });

    await service.process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'a red bicycle',
        model,
        ...(size ? { size } : {}),
        ...bodyExtra,
      } as any,
      logger: silentLogger,
    });

    return {
      rendered: mockGeminiGenerate.mock.calls[0]?.[1],
      billed: estimateCredits.mock.calls[0]?.[2] as { size?: string; inputImageCount?: number } | undefined,
    };
  };

  it('passes skipCache once per image so an admin toggle applies on the next image', async () => {
    vi.mocked(getSettingsMap).mockClear();

    await generateWith(ImageModels.GPT_IMAGE_2, ModelBackend.OpenAI);

    // One fresh map per request, shared by the credit gate and moderation.
    expect(vi.mocked(getSettingsMap).mock.calls.map(([, options]) => options)).toEqual([{ skipCache: true }]);
  });

  it('holds credits for one image when a Kontext request asks for several', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([
      {
        id: ImageModels.FLUX_KONTEXT_PRO,
        type: 'image',
        name: ImageModels.FLUX_KONTEXT_PRO,
        backend: ModelBackend.Gemini,
        contextWindow: 10000,
        max_tokens: 10000,
        supportsImageVariation: false,
        pricing: { 1: { input: 0, output: 0 } },
      } as unknown as ModelInfo,
    ]);
    mockGeminiGenerate.mockReset();
    mockGeminiGenerate.mockResolvedValue([]);
    const service = makeProcessService();
    const estimateCredits = vi
      .spyOn(service as any, 'estimateCredits')
      .mockReturnValue({ requiredCredits: 0, usdCost: 0 });
    vi.mocked(getSettingsMap).mockResolvedValueOnce({ enforceCredits: 'true' }).mockResolvedValueOnce({});

    await service.process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'a red bicycle',
        model: ImageModels.FLUX_KONTEXT_PRO,
        n: 3,
      } as any,
      logger: silentLogger,
    });

    expect(estimateCredits.mock.calls[0]?.[1]).toBe(1);
  });

  it.each([
    [ImageModels.GPT_IMAGE_1_5, '1440x810', '1024x1024'],
    [ImageModels.GPT_IMAGE_1_5, '2048x2048', '1024x1024'],
    [ImageModels.GPT_IMAGE_1_5, '1536x1024', '1536x1024'],
    [ImageModels.GPT_IMAGE_2, '2048x2048', '2048x2048'],
    [ImageModels.GPT_IMAGE_2, 'auto', 'auto'],
  ])('%s asked for %s bills and renders at %s', async (model, size, expected) => {
    const { rendered, billed } = await generateWith(model, ModelBackend.OpenAI, size);
    expect(rendered).toMatchObject({ size: expected });
    expect(billed).toMatchObject({ size: expected });
  });

  // OpenAIImageService falls an out-of-constraint gpt-image-2 size back before rendering, so
  // the size recorded and billed here falls back the same way rather than naming a size
  // that never renders.
  it('falls an out-of-constraint gpt-image-2 size back to the tier default', async () => {
    const { rendered, billed } = await generateWith(ImageModels.GPT_IMAGE_2, ModelBackend.OpenAI, '5000x5000');
    expect(rendered).toMatchObject({ size: '1024x1024' });
    expect(billed).toMatchObject({ size: '1024x1024' });
  });

  const refs = [cleanFile('a'), cleanFile('b')];

  it.each([ImageModels.FLUX_2_PRO, ImageModels.FLUX_3_IMAGE])(
    'forwards both attached %s images to the BFL service',
    async model => {
      const { rendered } = await generateWith(
        model,
        ModelBackend.BFL,
        undefined,
        { fabFileIds: ['a', 'b'] },
        { files: refs, supportsImageVariation: true }
      );
      expect(rendered).toMatchObject({
        reference_images: [Buffer.from('fab/a').toString('base64'), Buffer.from('fab/b').toString('base64')],
      });
      expect(rendered).not.toHaveProperty('image_prompt');
    }
  );

  it('sends FLUX 3 references to BFL in referenceImageFabFileIds order', async () => {
    const { rendered } = await generateWith(
      ImageModels.FLUX_3_IMAGE,
      ModelBackend.BFL,
      undefined,
      { referenceImageFabFileIds: ['b', 'a'] },
      { files: refs }
    );
    expect(rendered?.reference_images).toEqual([
      Buffer.from('fab/b').toString('base64'),
      Buffer.from('fab/a').toString('base64'),
    ]);
  });

  it('forwards explicit FLUX.2 references without a primary image', async () => {
    const { rendered } = await generateWith(
      ImageModels.FLUX_2_PRO,
      ModelBackend.BFL,
      undefined,
      { referenceImageFabFileIds: ['a', 'b'] },
      { files: refs }
    );
    expect(rendered?.reference_images).toEqual([
      Buffer.from('fab/a').toString('base64'),
      Buffer.from('fab/b').toString('base64'),
    ]);
  });

  it('holds each unique reference image as an input image', async () => {
    const { billed } = await generateWith(
      ImageModels.GPT_IMAGE_2,
      ModelBackend.OpenAI,
      undefined,
      { referenceImageFabFileIds: ['a', 'a', 'b'] },
      { files: refs }
    );
    expect(billed?.inputImageCount).toBe(2);
  });

  it('holds the workbench primary on top of the references', async () => {
    const { billed } = await generateWith(
      ImageModels.GPT_IMAGE_2,
      ModelBackend.OpenAI,
      undefined,
      { fabFileIds: ['primary'], referenceImageFabFileIds: ['a', 'b'] },
      { files: [cleanFile('primary'), ...refs], supportsImageVariation: true }
    );
    expect(billed?.inputImageCount).toBe(3);
  });

  // The client sends every workbench file id, so a PDF on the workbench must not be billed as
  // an input image when nothing is actually sent.
  it('holds no primary for a workbench file that is not an image', async () => {
    const { billed } = await generateWith(
      ImageModels.GPT_IMAGE_2,
      ModelBackend.OpenAI,
      undefined,
      { fabFileIds: ['doc'] },
      { files: [cleanFile('doc', 'application/pdf')], supportsImageVariation: true }
    );
    expect(billed?.inputImageCount).toBe(0);
  });

  it('holds the carried-forward history image on a continuation', async () => {
    const { billed } = await generateWith(
      ImageModels.GPT_IMAGE_2,
      ModelBackend.OpenAI,
      undefined,
      { intent: 'continuation' },
      { recentMessages: [{ id: 'm1', images: ['prior.png'] }], supportsImageVariation: true }
    );
    expect(billed?.inputImageCount).toBe(1);
  });

  it('holds no primary on a continuation with no prior image', async () => {
    const { billed } = await generateWith(
      ImageModels.GPT_IMAGE_2,
      ModelBackend.OpenAI,
      undefined,
      { intent: 'continuation' },
      { supportsImageVariation: true }
    );
    expect(billed?.inputImageCount).toBe(0);
  });

  it('holds no input images for a plain text-to-image request', async () => {
    const { billed } = await generateWith(ImageModels.GPT_IMAGE_2, ModelBackend.OpenAI);
    expect(billed?.inputImageCount).toBe(0);
  });

  it('leaves an absent GPT-Image size absent so the renderer picks the tier default', async () => {
    const { rendered, billed } = await generateWith(ImageModels.GPT_IMAGE_2, ModelBackend.OpenAI);
    expect(rendered?.size).toBeUndefined();
    expect(billed?.size).toBeUndefined();
  });

  // The OpenAI size rule must not be applied to other providers: BFL takes its own
  // dimensions, which the legacy dall-e list would reject. Only BFL's 32px grid applies
  // (810 -> 800); Flux pricing ignores size, so the billed size stays as requested.
  it('forwards a BFL size to BFL on its own grid', async () => {
    const { rendered, billed } = await generateWith(ImageModels.FLUX_PRO_1_1, ModelBackend.BFL, '1440x810');
    expect(rendered).toMatchObject({ width: 1440, height: 800 });
    expect(billed).toMatchObject({ size: '1440x810' });
  });
});

describe('ImageGenerationService.invoke (retry quest bound to its session)', () => {
  const makeInvokeService = (questSessionId: string) => {
    const update = vi.fn(async () => undefined);
    const startImageGenerationProcess = vi.fn(async () => undefined);
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        sessions: { findById: vi.fn(async () => ({ id: 'session1' }) as ISessionDocument) },
        quests: {
          update,
          getMostRecentChatHistory: vi.fn(async () => []),
          findById: vi.fn(
            async () =>
              ({
                id: 'quest1',
                sessionId: questSessionId,
                // The prior run failed; the retry must not inherit its error state.
                status: 'done',
                type: 'error',
                errorCode: 'insufficient_credits',
              }) as any
          ),
        },
      },
      startImageGenerationProcess,
    } as any);
    const invoke = () =>
      service.invoke({
        body: {
          sessionId: 'session1',
          questId: 'quest1',
          prompt: 'a cat',
          model: ImageModels.FLUX_PRO_1_1,
          fabFileIds: [],
        } as any,
        userId: 'user1',
      });
    return { invoke, update, startImageGenerationProcess };
  };

  it('refuses a questId from another session before touching the quest', async () => {
    const { invoke, update, startImageGenerationProcess } = makeInvokeService('other-session');
    await expect(invoke()).rejects.toThrow('Quest not found');
    expect(update).not.toHaveBeenCalled();
    expect(startImageGenerationProcess).not.toHaveBeenCalled();
  });

  it('retries a quest from the same session', async () => {
    const { invoke, update } = makeInvokeService('session1');
    await invoke();
    expect(update).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: 'quest1', type: 'message' }), {
      unset: ['status', 'errorCode'],
    });
  });

  it('settles the quest as a done error when the process fails to start', async () => {
    const { invoke, update, startImageGenerationProcess } = makeInvokeService('session1');
    startImageGenerationProcess.mockRejectedValueOnce(new Error('queue unavailable'));
    await invoke();
    expect(update).toHaveBeenLastCalledWith({
      id: 'quest1',
      type: 'error',
      status: 'done',
      reply: 'queue unavailable',
    });
  });
});

describe('ImageGenerationService quest partial writes', () => {
  const geminiModelInfo = {
    id: ImageModels.GEMINI_3_PRO_IMAGE,
    type: 'image',
    name: ImageModels.GEMINI_3_PRO_IMAGE,
    backend: ModelBackend.Gemini,
    contextWindow: 10000,
    max_tokens: 10000,
    supportsImageVariation: true,
    pricing: { 1: { input: 0, output: 0 } },
  } as unknown as ModelInfo;

  const makeService = (
    opts: {
      startImageGenerationProcess?: ReturnType<typeof vi.fn>;
      saveGeneratedAsset?: SaveGeneratedAssetFn;
      spendFreezes?: { findActiveForSubject: ReturnType<typeof vi.fn> };
      keySpend?: typeof noKeySpend;
    } = {}
  ) => {
    const quest: Record<string, unknown> = {
      id: 'quest1',
      sessionId: 'session1',
      prompt: 'make it blue',
      type: 'message',
      status: undefined,
      promptMeta: { marker: 'meta' },
    };
    const update = vi.fn(async () => undefined);
    const creditHolds = makeCreditHolds();
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      creditHolds,
      db: {
        spendFreezes: opts.spendFreezes ?? notFrozen,
        keySpend: opts.keySpend ?? noKeySpend,
        sessions: { findById: vi.fn(async () => ({ id: 'session1' }) as ISessionDocument) },
        quests: {
          findById: vi.fn(async () => quest as never),
          update,
          updateMany: vi.fn(async () => undefined),
          getMostRecentChatHistory: vi.fn(async () => []),
        },
        users: { findById: vi.fn(async () => ({ id: 'user1', currentCredits: 1_000_000 })) },
        organizations: { findById: vi.fn(async () => null) },
        creditTransactions: {},
        fabFiles: {
          findAccessibleInIds: vi.fn(async (ids: string[]) =>
            [
              { id: 'f1', filePath: 'data:image/png;base64,AAAA', mimeType: 'image/png', moderationStatus: 'clean' },
            ].filter(file => ids.includes(file.id))
          ),
        },
      },
      startImageGenerationProcess: opts.startImageGenerationProcess ?? vi.fn(async () => undefined),
      saveGeneratedAsset: opts.saveGeneratedAsset ?? vi.fn(async () => ({ saved: true })),
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: { upload: vi.fn().mockResolvedValue('generated/output.png') },
      fabFileStorage: { getSignedUrl: vi.fn(async (path: string) => path) },
      wsHttpsUrl: 'https://ws.example.com',
    } as never);
    return { service, update, quest, creditHolds };
  };

  // Turns credit enforcement on so quest.creditsUsed is a real number (7) on the partial writes.
  const enforceCredits = (
    service: ImageGenerationService,
    cost: { requiredCredits: number; usdCost: number } = { requiredCredits: 7, usdCost: 7 / CREDITS_PER_USD_COST }
  ) => {
    vi.spyOn(service as unknown as { estimateCredits: () => unknown }, 'estimateCredits').mockReturnValue(cost);
    // One fresh map per request carries both the credit gate and moderation.
    vi.mocked(getSettingsMap).mockResolvedValueOnce({ enforceCredits: 'true' });
  };

  // Drops any queued enforceCredits value that process() did not consume, so it cannot leak.
  afterEach(() => {
    vi.mocked(getSettingsMap).mockReset().mockResolvedValue({});
    vi.unstubAllEnvs();
  });

  // The promptMeta invoke() builds for the `a cat` FLUX_PRO_1_1 body below.
  const invokePromptMeta = {
    model: {
      name: ImageModels.FLUX_PRO_1_1,
      parameters: { safety_tolerance: 2, prompt_upsampling: false },
      type: 'image',
    },
    session: { id: 'session1', userId: 'user1' },
    prompt: 'a cat',
    questId: 'quest1',
    context: {
      totalMessageCount: 1,
      mementoCount: 0,
      systemPrompt: 'Image generation request',
      userPrompt: 'a cat',
      attachedFiles: [],
      sessionFileIds: [],
      messageFileIds: [],
      globalSystemFileIds: [],
      userSystemFileIds: [],
      projectSystemFileIds: [],
      dedupedSystemPrompts: [],
      totalSystemPromptCount: 0,
      duplicateSystemPromptCount: 0,
    },
    performance: {},
    statusLog: statusLog('Image generation started'),
  };

  const callArgs = (update: ReturnType<typeof vi.fn>) => update.mock.calls.map(c => c[0] as Record<string, unknown>);

  const invoke = (service: ImageGenerationService, extra: Record<string, unknown> = {}) =>
    service.invoke({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        prompt: 'a cat',
        model: ImageModels.FLUX_PRO_1_1,
        fabFileIds: [],
        ...extra,
      } as never,
      userId: 'user1',
    });

  const processEdit = (service: ImageGenerationService, generationId?: string, logger: Logger = silentLogger) =>
    service.process({
      body: {
        generationId,
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'make it blue',
        model: ImageModels.GEMINI_3_PRO_IMAGE,
        fabFileIds: ['f1'],
        intent: 'continuation',
      } as never,
      logger,
    });

  it('invoke retry writes exactly images, replies, type, promptMeta and an undefined promptEnhancement when none is given', async () => {
    const { service, update } = makeService();
    await invoke(service);

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toStrictEqual({
      id: 'quest1',
      images: [],
      replies: [],
      type: 'message',
      promptMeta: invokePromptMeta,
      promptEnhancement: undefined,
    });
    expect(update.mock.calls[0][1]).toStrictEqual({ unset: ['status', 'errorCode'] });
  });

  it('invoke retry also persists the promptEnhancement when one is given', async () => {
    const { service, update } = makeService();
    const promptEnhancement = { originalPrompt: 'a cat', enhancedPrompt: 'a fluffy cat', promptWasEnhanced: true };
    await invoke(service, { promptEnhancement });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toStrictEqual({
      id: 'quest1',
      images: [],
      replies: [],
      type: 'message',
      promptMeta: invokePromptMeta,
      promptEnhancement,
    });
    expect(update.mock.calls[0][1]).toStrictEqual({ unset: ['status', 'errorCode'] });
  });

  it('invoke catch writes exactly type, status and reply', async () => {
    const startImageGenerationProcess = vi.fn(async () => {
      throw new Error('queue down');
    });
    const { service, update } = makeService({ startImageGenerationProcess });
    await invoke(service);

    // The retry reset, then the error write; a third (e.g. a whole-quest write) is a regression.
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[0][0]).toStrictEqual({
      id: 'quest1',
      images: [],
      replies: [],
      type: 'message',
      promptMeta: invokePromptMeta,
      promptEnhancement: undefined,
    });
    expect(update.mock.calls[0][1]).toStrictEqual({ unset: ['status', 'errorCode'] });
    expect(callArgs(update).find(arg => arg.type === 'error')).toStrictEqual({
      id: 'quest1',
      type: 'error',
      status: 'done',
      reply: 'queue down',
    });
  });

  it('process success writes exactly reply, replies, images, status, promptMeta and creditsUsed', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    mockGeminiEdit.mockResolvedValue({ type: 'success', dataUrl: 'data:image/png;base64,RESULT' });
    const { service, update } = makeService();
    enforceCredits(service);
    await processEdit(service);

    expect(update).toHaveBeenCalledTimes(1);
    expect(callArgs(update).find(arg => arg.status === 'done')).toStrictEqual({
      id: 'quest1',
      reply: '',
      replies: [],
      images: ['generated/output.png'],
      status: 'done',
      promptMeta: {
        marker: 'meta',
        session: { id: 'session1', userId: 'user1' },
        performance: { totalResponseTime: expect.any(Number), modelInferenceTime: expect.any(Number) },
        generatedImageReferences: ['generated/output.png'],
        statusLog: statusLog(
          'Preparing to paint...',
          'Now painting...',
          'Tucking your image into storage...',
          'Adding to the notebook...',
          'Image generation completed'
        ),
      },
      creditsUsed: 7,
    });
  });

  it('persists the settled draw rather than the round-up pre-flight figure', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    mockGeminiEdit.mockResolvedValue({ type: 'success', dataUrl: 'data:image/png;base64,RESULT' });
    settlementDraw.mockReturnValue(0.75);
    const { service, update } = makeService();
    // The gate reserved 7; settlement draws on 6.5 credits and must persist 6.
    enforceCredits(service, { requiredCredits: 7, usdCost: 6.5 / CREDITS_PER_USD_COST });
    await processEdit(service);

    expect(callArgs(update).find(arg => arg.status === 'done')?.creditsUsed).toBe(6);
  });

  it('ends the quest with insufficient_credits and never calls the provider when the hold is refused', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    const { service, update, creditHolds } = makeService();
    enforceCredits(service);
    creditHolds.hold.mockRejectedValueOnce(insufficientCreditsError('Not enough credits.'));
    await processEdit(service);

    expect(callArgs(update).find(arg => arg.type === 'error')).toMatchObject({
      status: 'done',
      errorCode: 'insufficient_credits',
    });
    expect(mockGeminiEdit).not.toHaveBeenCalled();
    expect(creditHolds.release).not.toHaveBeenCalled();
    expect(creditHolds.settle).not.toHaveBeenCalled();
  });

  it('releases the hold and never settles when the provider call rejects after the hold', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    mockGeminiEdit.mockRejectedValue(new Error('provider down'));
    const { service, creditHolds } = makeService();
    enforceCredits(service);
    await processEdit(service);

    expect(creditHolds.hold).toHaveBeenCalledTimes(1);
    const hold = await creditHolds.hold.mock.results[0]?.value;
    expect(creditHolds.release).toHaveBeenCalledTimes(1);
    expect(creditHolds.release).toHaveBeenCalledWith(
      hold,
      expect.objectContaining({ featureLabel: 'image generation' })
    );
    expect(creditHolds.settle).not.toHaveBeenCalled();
  });

  it('draws and debits nothing when credit enforcement is off', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    mockGeminiEdit.mockResolvedValue({ type: 'success', dataUrl: 'data:image/png;base64,RESULT' });
    const { service, update, quest, creditHolds } = makeService();
    // A quest that already carries a pre-flight figure: without the enforcement term the
    // settlement would draw and debit it even though billing is off.
    quest.creditsUsed = 7;
    // Enforcement can only be off on self-host; hosted resolves it on regardless of the stored row.
    vi.stubEnv('B4M_SELF_HOST', 'true');
    settlementDraw.mockClear();
    // The credit gate, then moderation; enforcement off means no estimateCredits call.
    vi.mocked(getSettingsMap).mockResolvedValueOnce({ enforceCredits: 'false' }).mockResolvedValueOnce({});
    await processEdit(service);

    expect(settlementDraw).not.toHaveBeenCalled();
    expect(creditHolds.hold).not.toHaveBeenCalled();
    expect(creditHolds.settle).not.toHaveBeenCalled();
    expect(callArgs(update).find(arg => arg.status === 'done')?.creditsUsed).toBe(7);
  });

  it('refuses a key at its monthly spend cap with spend_cap_exceeded before the hold and the provider call', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    const findSpendState = vi.fn(async () => ({
      name: 'capped key',
      userId: 'user1',
      monthlySpendCap: 1,
      monthSpend: { period: monthlySpendPeriod(new Date()), credits: 5 },
    }));
    const { service, update, creditHolds } = makeService({
      keySpend: { ...noKeySpend, userApiKeys: { ...noKeySpend.userApiKeys, findSpendState } },
    });
    enforceCredits(service);

    await service.process({
      body: {
        sessionId: 'session1',
        questId: 'quest1',
        userId: 'user1',
        prompt: 'make it blue',
        model: ImageModels.GEMINI_3_PRO_IMAGE,
        fabFileIds: ['f1'],
        intent: 'continuation',
        apiKeyId: 'key-1',
      } as never,
      logger: silentLogger,
    });

    expect(findSpendState).toHaveBeenCalledWith('key-1');
    expect(creditHolds.hold).not.toHaveBeenCalled();
    expect(mockGeminiEdit).not.toHaveBeenCalled();
    expect(callArgs(update).find(arg => arg.type === 'error')?.errorCode).toBe('spend_cap_exceeded');
  });

  describe('spend freeze with credit enforcement off', () => {
    const arrangeFreeze = (freeze: { scopeType: 'User'; frozenAt: Date } | null) => {
      vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
      mockGeminiEdit.mockReset();
      mockGeminiEdit.mockResolvedValue({ type: 'success', dataUrl: 'data:image/png;base64,RESULT' });
      // Enforcement can only be off on self-host; hosted resolves it on regardless of the stored row.
      vi.stubEnv('B4M_SELF_HOST', 'true');
      vi.mocked(getSettingsMap).mockResolvedValueOnce({ enforceCredits: 'false' }).mockResolvedValueOnce({});
      const findActiveForSubject = vi.fn(async () => freeze);
      return { findActiveForSubject, ...makeService({ spendFreezes: { findActiveForSubject } }) };
    };

    it('refuses a frozen subject with spend_frozen before the provider call', async () => {
      const { service, update, creditHolds, findActiveForSubject } = arrangeFreeze({
        scopeType: 'User',
        frozenAt: new Date('2026-11-16T10:00:00.000Z'),
      });

      await processEdit(service);

      expect(findActiveForSubject).toHaveBeenCalledWith({ userId: 'user1', organizationId: null, apiKeyId: undefined });
      expect(mockGeminiEdit).not.toHaveBeenCalled();
      expect(creditHolds.hold).not.toHaveBeenCalled();
      expect(callArgs(update).find(arg => arg.type === 'error')?.errorCode).toBe('spend_frozen');
    });

    it('generates for an unfrozen subject', async () => {
      const { service, update, creditHolds, findActiveForSubject } = arrangeFreeze(null);

      await processEdit(service);

      expect(findActiveForSubject).toHaveBeenCalledTimes(1);
      expect(mockGeminiEdit).toHaveBeenCalledTimes(1);
      expect(creditHolds.hold).not.toHaveBeenCalled();
      expect(callArgs(update).find(arg => arg.status === 'done')).toBeDefined();
    });
  });

  describe('saving generated images to the user files', () => {
    const arrange = (saveGeneratedAsset: SaveGeneratedAssetFn) => {
      vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
      mockGeminiEdit.mockReset();
      mockGeminiEdit.mockResolvedValue({ type: 'success', dataUrl: 'data:image/png;base64,RESULT' });
      return makeService({ saveGeneratedAsset });
    };

    it('saves the stored image once, keyed by generationId and image index', async () => {
      const save = vi.fn<SaveGeneratedAssetFn>(async () => ({ saved: true }) as never);
      const { service } = arrange(save);
      await processEdit(service, 'gen-1');

      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][0]).toMatchObject({
        userId: 'user1',
        sessionId: 'session1',
        questId: 'quest1',
        contentType: 'image/png',
        // The chat image's key, so a later "save to Files" of it finds this generation.
        generatedOutputKey: 'generated/output.png',
        generation: {
          generator: 'image',
          provider: ModelBackend.Gemini,
          modelId: ImageModels.GEMINI_3_PRO_IMAGE,
          prompt: 'make it blue',
          jobId: 'gen-1-0',
        },
      });
    });

    const processGenerate = (service: ImageGenerationService, generationId: string) =>
      service.process({
        body: {
          generationId,
          sessionId: 'session1',
          questId: 'quest1',
          userId: 'user1',
          prompt: 'make it blue',
          model: ImageModels.GEMINI_3_PRO_IMAGE,
          n: 2,
        } as never,
        logger: silentLogger,
      });

    const twoImages = ['data:image/png;base64,ONE', 'data:image/png;base64,TWO'];

    it('records edit_source and reference lineage plus the request', async () => {
      const save = vi.fn<SaveGeneratedAssetFn>(async () => ({ saved: true }) as never);
      const { service } = arrange(save);
      // Reference images only ride on gpt-image models.
      vi.mocked(getAvailableModels).mockResolvedValue([{ ...geminiModelInfo, id: ImageModels.GPT_IMAGE_2 } as never]);
      mockGeminiGenerate.mockReset();
      mockGeminiGenerate.mockResolvedValue(twoImages.slice(0, 1));
      mockGeminiEdit.mockResolvedValue({ type: 'success', dataUrl: twoImages[0] });
      await service.process({
        body: {
          generationId: 'gen-1',
          sessionId: 'session1',
          questId: 'quest1',
          userId: 'user1',
          prompt: 'make it blue',
          model: ImageModels.GPT_IMAGE_2,
          fabFileIds: ['f1'],
          referenceImageFabFileIds: ['f1'],
        } as never,
        logger: silentLogger,
      });

      const saved = save.mock.calls[0][0];
      expect(saved.derivedFrom).toEqual([
        { fileId: 'f1', role: 'edit_source' },
        { fileId: 'f1', role: 'reference' },
      ]);
      expect(saved.generation.request).toMatchObject({ model: ImageModels.GPT_IMAGE_2, prompt: 'make it blue' });
    });

    it('saves each of two images with its own index-suffixed jobId', async () => {
      const save = vi.fn<SaveGeneratedAssetFn>(async () => ({ saved: true }) as never);
      const { service } = arrange(save);
      mockGeminiGenerate.mockReset();
      mockGeminiGenerate.mockResolvedValue(twoImages);
      await processGenerate(service, 'gen-1');

      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls.map(call => call[0].generation?.jobId).sort()).toEqual(['gen-1-0', 'gen-1-1']);
    });

    it('stamps each saved image with its own chat image key', async () => {
      const save = vi.fn<SaveGeneratedAssetFn>(async () => ({ saved: true }) as never);
      const { service } = arrange(save);
      const { upload } = (service as unknown as { storage: { upload: ReturnType<typeof vi.fn> } }).storage;
      upload.mockImplementation(async (_buffer: unknown, filename: string) => `generated/${filename}`);
      mockGeminiGenerate.mockReset();
      mockGeminiGenerate.mockResolvedValue(twoImages);
      await processGenerate(service, 'gen-1');

      const uploaded = upload.mock.results.map(result => result.value);
      const keys = save.mock.calls.map(call => call[0].generatedOutputKey);
      expect(new Set(keys).size).toBe(2);
      expect(await Promise.all(uploaded)).toEqual(expect.arrayContaining(keys));
    });

    it('saves nothing when moderation blocks the second image', async () => {
      const save = vi.fn<SaveGeneratedAssetFn>(async () => ({ saved: true }) as never);
      const { service, update } = arrange(save);
      mockGeminiGenerate.mockReset();
      mockGeminiGenerate.mockResolvedValue(twoImages);
      vi.mocked(moderateImageOrThrow)
        .mockImplementationOnce(async () => undefined)
        .mockImplementationOnce(async () => {
          throw new Error('blocked by moderation');
        });
      await processGenerate(service, 'gen-1');

      expect(save).not.toHaveBeenCalled();
      expect(callArgs(update).find(arg => arg.type === 'error')).toMatchObject({ status: 'done' });
    });

    it.each(['edit', 'generation'] as const)('saves nothing when billing fails for %s', async mode => {
      const save = vi.fn<SaveGeneratedAssetFn>(async () => ({ saved: true }) as never);
      const { service, update, creditHolds } = arrange(save);
      enforceCredits(service);
      creditHolds.settle.mockRejectedValueOnce(new Error('billing down'));
      if (mode === 'generation') {
        mockGeminiGenerate.mockReset();
        mockGeminiGenerate.mockResolvedValue(twoImages);
        await processGenerate(service, 'gen-1');
        expect(mockGeminiGenerate).toHaveBeenCalledTimes(1);
      } else {
        await processEdit(service, 'gen-1');
        expect(mockGeminiEdit).toHaveBeenCalledTimes(1);
      }

      expect(save).not.toHaveBeenCalled();
      expect(creditHolds.settle).toHaveBeenCalledTimes(1);
      expect(creditHolds.release).toHaveBeenCalledTimes(1);
      expect(callArgs(update).find(arg => arg.type === 'error')).toMatchObject({ reply: 'billing down' });
    });

    it('saves nothing when the done write fails', async () => {
      const save = vi.fn<SaveGeneratedAssetFn>(async () => ({ saved: true }) as never);
      const { service, update } = arrange(save);
      update.mockImplementation(async (arg: Record<string, unknown>) => {
        if ('images' in arg) throw new Error('write failed');
        return undefined;
      });
      await processEdit(service, 'gen-1');

      expect(save).not.toHaveBeenCalled();
      expect(callArgs(update).find(arg => arg.type === 'error')).toMatchObject({ reply: 'write failed' });
    });

    it('still finishes the quest when the save rejects', async () => {
      const { service, update } = arrange(vi.fn(async () => Promise.reject(new Error('disk full'))));
      await processEdit(service, 'gen-1');

      expect(callArgs(update).find(arg => arg.status === 'done')).toMatchObject({
        status: 'done',
        images: ['generated/output.png'],
      });
    });

    it('still finishes the quest when the save reports storage_limit', async () => {
      const { service, update } = arrange(vi.fn(async () => ({ saved: false, reason: 'storage_limit' }) as never));
      await processEdit(service, 'gen-1');

      expect(callArgs(update).find(arg => arg.status === 'done')).toMatchObject({
        status: 'done',
        images: ['generated/output.png'],
      });
    });
  });

  it('invoke stamps a non-empty generationId on the queued body', async () => {
    const startImageGenerationProcess = vi.fn(async () => undefined);
    const { service } = makeService({ startImageGenerationProcess });
    await invoke(service);

    const [queued] = startImageGenerationProcess.mock.calls[0] as unknown as [{ generationId?: unknown }];
    expect(typeof queued.generationId).toBe('string');
    expect(queued.generationId).not.toBe('');
  });

  it('invoke stamps a fresh generationId on each retry of the same quest', async () => {
    const startImageGenerationProcess = vi.fn(async () => undefined);
    const { service } = makeService({ startImageGenerationProcess });
    await invoke(service);
    await invoke(service);

    const [first, second] = startImageGenerationProcess.mock.calls.map(
      call => (call as unknown as [{ generationId?: string }])[0].generationId
    );
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });

  it('process Gemini clarification writes exactly reply, type, status, promptMeta and creditsUsed', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    mockGeminiEdit.mockResolvedValue({
      type: 'clarification',
      clarificationId: 'clar1',
      question: 'Which blue?',
      originalPrompt: 'make it blue',
    });
    const { service, update, creditHolds } = makeService();
    enforceCredits(service);
    await processEdit(service);

    expect(creditHolds.release).toHaveBeenCalledTimes(1);
    expect(creditHolds.settle).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    const call = callArgs(update).find(arg => arg.type === 'message');
    expect(call).toStrictEqual({
      id: 'quest1',
      reply: expect.stringContaining('Which blue?'),
      type: 'message',
      status: 'done',
      promptMeta: {
        marker: 'meta',
        session: { id: 'session1', userId: 'user1' },
        imageClarification: expect.any(Object),
        statusLog: statusLog('Preparing to paint...', 'Now painting...', 'Clarification requested'),
      },
      creditsUsed: 7,
    });
    expect((call?.promptMeta as { imageClarification?: unknown }).imageClarification).toStrictEqual({
      clarificationId: 'clar1',
      question: 'Which blue?',
      originalPrompt: 'make it blue',
      timestamp: expect.any(Date),
    });
  });

  it('process error writes exactly the seven error fields', async () => {
    vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
    mockGeminiEdit.mockReset();
    mockGeminiEdit.mockRejectedValue(new Error('provider down'));
    const { service, update } = makeService();
    await processEdit(service);

    expect(update).toHaveBeenCalledTimes(1);
    expect(callArgs(update).find(arg => arg.type === 'error')).toStrictEqual({
      id: 'quest1',
      prompt: 'make it blue',
      reply: 'provider down',
      type: 'error',
      status: 'done',
      errorCode: undefined,
      // A literal, not quest.promptMeta: process() mutates that object in place, so comparing
      // against it would pass whatever statusLog was written.
      promptMeta: {
        marker: 'meta',
        session: { id: 'session1', userId: 'user1' },
        statusLog: statusLog('Preparing to paint...', 'Now painting...', 'Error: provider down'),
      },
    });
  });

  describe('error log level (only error level forwards to the Slack alert channel)', () => {
    const makeLogger = () => ({ ...silentLogger, warn: vi.fn(), error: vi.fn() }) as unknown as Logger;

    beforeEach(() => {
      vi.mocked(getAvailableModels).mockResolvedValue([geminiModelInfo]);
      mockGeminiEdit.mockReset();
    });

    it('logs a content-policy block at warn with only the request id, never at error', async () => {
      mockGeminiEdit.mockRejectedValue(new ImageModerationBlockedError('blocked by policy', 'req_abc'));
      const logger = makeLogger();
      const { service, update } = makeService();
      await processEdit(service, undefined, logger);

      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith('Error processing image generation:', {
        kind: 'moderation_blocked',
        provider: 'openai',
        requestId: 'req_abc',
      });
      expect(callArgs(update).find(arg => arg.type === 'error')?.reply).toBe('blocked by policy');
    });

    it('logs a provider timeout at warn, never at error, and still shows the user its message', async () => {
      mockGeminiEdit.mockRejectedValue(
        new ImageProviderUnavailableError('try again later', { provider: 'bfl', reason: 'polling_timeout' })
      );
      const logger = makeLogger();
      const { service, update } = makeService();
      await processEdit(service, undefined, logger);

      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        'Error processing image generation:',
        expect.objectContaining({ kind: 'provider_unavailable', reason: 'polling_timeout' })
      );
      expect(callArgs(update).find(arg => arg.type === 'error')?.reply).toBe('try again later');
    });

    it('still logs any other failure at error', async () => {
      const failure = new Error('provider down');
      mockGeminiEdit.mockRejectedValue(failure);
      const logger = makeLogger();
      const { service } = makeService();
      await processEdit(service, undefined, logger);

      expect(logger.error).toHaveBeenCalledWith('Error processing image generation:', failure);
    });
  });
});

describe('ImageGenerationService.process (terminal state on early failure)', () => {
  const body = {
    sessionId: 'session1',
    questId: 'quest1',
    userId: 'user1',
    prompt: 'a red bicycle',
    model: ImageModels.GEMINI_2_5_FLASH_IMAGE,
  } as any;

  const makeService = (questStatus: string | undefined, usersFindById: ReturnType<typeof vi.fn>) => {
    const quest = { id: 'quest1', sessionId: 'session1', status: questStatus } as any;
    const update = vi.fn(async () => undefined);
    const service = new ImageGenerationService({
      assertModelAdmission: async () => {},
      db: {
        spendFreezes: notFrozen,
        keySpend: noKeySpend,
        quests: { findById: vi.fn(async () => quest), update, updateMany: vi.fn(async () => undefined) },
        users: { findById: usersFindById },
        organizations: { findById: vi.fn(async () => null) },
      },
      logEvent: vi.fn().mockResolvedValue(undefined),
      abilityGetter: vi.fn().mockReturnValue({}),
      storage: {} as any,
      fabFileStorage: {} as any,
      wsHttpsUrl: 'https://ws.example.com',
    } as any);
    return { service, quest, update };
  };

  beforeEach(() => {
    vi.mocked(startQuestHeartbeat).mockClear();
    vi.mocked(ClientMessageSender).mockClear();
  });

  it('settles the quest with an error and an error frame when the user lookup rejects', async () => {
    const { service, quest, update } = makeService(undefined, vi.fn().mockRejectedValue(new Error('db down')));

    await service.process({ body, logger: silentLogger });

    expect(quest.type).toBe('error');
    expect(quest.status).toBe('done');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ id: 'quest1', type: 'error', status: 'done' }));
    const sender = vi.mocked(ClientMessageSender).mock.results[0].value as { sendToClient: ReturnType<typeof vi.fn> };
    expect(sender.sendToClient).toHaveBeenCalledWith(
      'user1',
      'https://ws.example.com',
      expect.objectContaining({ quest: expect.objectContaining({ type: 'error', status: 'done' }) })
    );
  });

  it.each(['done', 'stopped'])('does nothing when the quest is already %s', async status => {
    const users = vi.fn();
    const { service, update } = makeService(status, users);

    await service.process({ body, logger: silentLogger });

    expect(startQuestHeartbeat).not.toHaveBeenCalled();
    expect(users).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

// process() looks the model up among the available models, and a retired one is no longer listed
// there, so a message queued with one (or sent by a stale client) must already carry its successor.
describe('ImageGenerationBodySchema (queued message) legacy model remap', () => {
  it('runs a queued gpt-image-1 job as gpt-image-2', () => {
    const body = ImageGenerationBodySchema.parse({
      prompt: 'a red apple',
      model: ImageModels.GPT_IMAGE_1,
      sessionId: 'session-1',
      questId: 'quest-1',
      userId: 'user-1',
    });

    expect(body.model).toBe(ImageModels.GPT_IMAGE_2);
  });
});
