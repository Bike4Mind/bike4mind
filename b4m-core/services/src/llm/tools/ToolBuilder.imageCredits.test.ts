import { beforeEach, describe, it, expect, vi } from 'vitest';
import { CREDITS_PER_USD_COST, ImageModels, ModelBackend, type ModelInfo } from '@bike4mind/common';
import { ToolBuilder, type ToolBuilderConfig } from './ToolBuilder';
import { resolveAggregateToolModel } from '../settleToolCredits';
import { estimateImageCredits } from '../../imageCost';
import { estimateGeneratedMediaUsd } from '../agentToolMediaCost';

// The real stochastic rounding, with its draw pinned so the reserved charge is assertable.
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

// What a draw of 0.5 settles for an exact USD cost: the floor, plus 1 when the fraction exceeds the draw.
const settledAtHalf = (usd: number) => {
  const raw = usd * CREDITS_PER_USD_COST;
  return Math.floor(raw) + (0.5 < raw - Math.floor(raw) ? 1 : 0);
};

// Drives the REAL settleImageCredits -> estimateImageCredits -> computeImageUsdCostPerImage
// chain that onToolFinish delegates to (and gateImageCredits -> validateUserCredits at onToolStart). The edit_image tool's own tests mock context.onStart,
// so they pin the billed model id but never price it - that gap let an id with no cost-table
// entry (FLUX_PRO_FILL) reach production as a thrown "Model not supported".
// Mirrors ToolBuilder.audioCredits.test.ts.

const makeBuilder = ({ credits = 1_000_000 }: { credits?: number } = {}) => {
  const toolCreditsMap = new Map<string, number[]>();
  const toolCreditModels = new Set<string>();
  const record = vi.fn().mockResolvedValue(undefined);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
  const deps = {
    user: { id: 'u1', currentCredits: credits },
    logger,
    db: { creditTransactions: {}, usageEvents: { record } },
    toolCreditsMap,
    toolCreditModels,
  } as unknown as ToolBuilderConfig;
  return { builder: new ToolBuilder(deps), toolCreditsMap, toolCreditModels, record };
};

const quest = () => ({ id: 'q1', sessionId: 's1', creditsUsed: 0, images: [] as string[] }) as never;

const imageModel = (id: ImageModels, backend: ModelBackend): ModelInfo =>
  ({ id, type: 'image', name: id, backend }) as ModelInfo;

const AVAILABLE_MODELS = [
  imageModel(ImageModels.FLUX_PRO_FILL, ModelBackend.BFL),
  imageModel(ImageModels.FLUX_PRO_1_1, ModelBackend.BFL),
  imageModel(ImageModels.GPT_IMAGE_1_5, ModelBackend.OpenAI),
];

describe('ToolBuilder.settleImageCredits - edit_image billing targets', () => {
  // FLUX_PRO_FILL is the only BFL model EDIT_SUPPORTED_IMAGE_MODELS allows, and the
  // edit_image fallback picks it for ANY BFL generation model with no explicit editModel.
  // Billing the model that renders is only correct if that model is actually priceable.
  it('reserves credits for a BFL edit billed as FLUX_PRO_FILL', () => {
    const { builder, toolCreditsMap } = makeBuilder();
    const q = quest();

    builder.settleImageCredits(
      'edit_image',
      q,
      { model: ImageModels.FLUX_PRO_FILL, n: 1, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    expect(toolCreditsMap.get('edit_image')).toEqual([settledAtHalf(0.05)]);
    expect((q as unknown as { creditsUsed: number }).creditsUsed).toBe(settledAtHalf(0.05));
  });

  it('records the usage event against the rendering model, not the generation model', () => {
    const { builder, record } = makeBuilder();

    builder.settleImageCredits(
      'edit_image',
      quest(),
      { model: ImageModels.FLUX_PRO_FILL, n: 1, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ model: ImageModels.FLUX_PRO_FILL });
  });

  // Named image_generation deliberately: this estimator is shared, and n only means something
  // on the generation side. The edit_image tool now bills IMAGES_PER_EDIT_REQUEST whatever
  // was asked for (see its own tests), because edit() returns a single image - so clamping n
  // HERE would silently stop generation billing for images it really does render.
  it('scales the reservation by n, which only generation can honor', () => {
    const { builder, toolCreditsMap } = makeBuilder();

    builder.settleImageCredits(
      'image_generation',
      quest(),
      { model: ImageModels.FLUX_PRO_FILL, n: 3, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    // Mirrors the production order of operations: per-image USD scaled by n, THEN drawn on.
    expect(toolCreditsMap.get('image_generation')).toEqual([settledAtHalf(0.05 * 3)]);
  });

  it('prices the OpenAI edit fallback too, so neither fallback branch can throw', () => {
    const { builder, toolCreditsMap } = makeBuilder();

    builder.settleImageCredits(
      'edit_image',
      quest(),
      { model: ImageModels.GPT_IMAGE_1_5, n: 1, quality: 'high', size: '1024x1024', paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    expect(toolCreditsMap.get('edit_image')?.[0]).toBeGreaterThan(0);
  });

  // Matches estimateGeneratedMediaUsd (the agent-mode rail), so both rails bill an edit's one
  // source image and nothing for a generation.
  it.each([
    ['edit_image', 1],
    ['image_generation', 0],
  ] as const)('%s holds %i input image(s)', (toolName, inputImageCount) => {
    const { builder, toolCreditsMap } = makeBuilder();
    const data = { model: ImageModels.GPT_IMAGE_1_5, n: 1, quality: 'high', size: '1024x1024' };

    builder.settleImageCredits(toolName, quest(), { ...data, paths: [] }, true, null, AVAILABLE_MODELS);

    const expected = estimateImageCredits(AVAILABLE_MODELS[2], 1, { ...data, inputImageCount } as never);
    expect(toolCreditsMap.get(toolName)).toEqual([settledAtHalf(expected.usdCost)]);
    expect(estimateGeneratedMediaUsd(toolName, data, AVAILABLE_MODELS)).toBe(expected.usdCost);
  });
});

// gpt-image-1.5, low quality, 1024x1024, one input image: 27.296 credits at the default rate.
describe('ToolBuilder image charge rounding', () => {
  const data = { model: ImageModels.GPT_IMAGE_1_5, n: 1, quality: 'low', size: '1024x1024' };

  it.each([
    [0.25, 28],
    [0.5, 27],
  ])('charges the floor or the round-up of a fractional cost (draw %s -> %s)', (draw, expected) => {
    settlementDraw.mockReturnValue(draw);
    const { builder, toolCreditsMap, record } = makeBuilder();
    const q = quest();

    builder.settleImageCredits('edit_image', q, { ...data, paths: [] }, true, null, AVAILABLE_MODELS);

    expect(toolCreditsMap.get('edit_image')).toEqual([expected]);
    expect((q as unknown as { creditsUsed: number }).creditsUsed).toBe(expected);
    expect(record.mock.calls[0][0]).toMatchObject({ creditsCharged: expected });
  });

  it('still gates on the round-up: 27 credits cannot start a call whose charge is 27 or 28', async () => {
    const { builder: short } = makeBuilder({ credits: 27 });
    const { builder: enough } = makeBuilder({ credits: 28 });

    await expect(short.gateImageCredits('edit_image', data, true, null, AVAILABLE_MODELS)).rejects.toThrow(
      /enough personal credits/
    );
    await expect(enough.gateImageCredits('edit_image', data, true, null, AVAILABLE_MODELS)).resolves.toBeUndefined();
  });
});

// The gate prices the call too (validateUserCredits), so an unpriceable edit target would
// throw "Model not supported" at onToolStart before the provider is ever reached.
describe('ToolBuilder.gateImageCredits - edit_image fallbacks are priceable', () => {
  it.each([
    { model: ImageModels.FLUX_PRO_FILL, n: 1 },
    { model: ImageModels.GPT_IMAGE_1_5, n: 1, quality: 'high', size: '1024x1024' },
  ])('admits an edit billed as $model', async data => {
    const { builder } = makeBuilder();

    await expect(builder.gateImageCredits('edit_image', data, true, null, AVAILABLE_MODELS)).resolves.toBeUndefined();
  });

  it('refuses an edit the wallet cannot cover', async () => {
    const { builder } = makeBuilder({ credits: 0 });

    await expect(
      builder.gateImageCredits('edit_image', { model: ImageModels.FLUX_PRO_FILL, n: 1 }, true, null, AVAILABLE_MODELS)
    ).rejects.toThrow(/enough personal credits/);
  });
});

describe('ToolBuilder.settleImageCredits - ledger model attribution', () => {
  // The quest's single aggregate tool_usage ledger row used to carry the CHAT model.
  // These lock the raw material that lets it carry the model that actually charged.
  it('records the billed image model as a charging model', () => {
    const { builder, toolCreditModels } = makeBuilder();

    builder.settleImageCredits(
      'image_generation',
      quest(),
      { model: ImageModels.FLUX_PRO_1_1, n: 1, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    expect(Array.from(toolCreditModels)).toEqual([ImageModels.FLUX_PRO_1_1]);
  });

  it('keeps both models when two image models charge in one turn', () => {
    const { builder, toolCreditModels } = makeBuilder();
    const q = quest();

    builder.settleImageCredits(
      'image_generation',
      q,
      { model: ImageModels.FLUX_PRO_1_1, n: 1, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );
    builder.settleImageCredits(
      'edit_image',
      q,
      { model: ImageModels.FLUX_PRO_FILL, n: 1, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    expect(Array.from(toolCreditModels).sort()).toEqual([ImageModels.FLUX_PRO_1_1, ImageModels.FLUX_PRO_FILL].sort());
  });

  it('records nothing when credit enforcement is off, since no ledger row is written', () => {
    const { builder, toolCreditModels } = makeBuilder();

    builder.settleImageCredits(
      'image_generation',
      quest(),
      { model: ImageModels.FLUX_PRO_1_1, n: 1, paths: [] },
      false,
      null,
      AVAILABLE_MODELS
    );

    expect(toolCreditModels.size).toBe(0);
  });
});

// Joins the two halves the unit tests cover separately: the set ToolBuilder populates
// feeds the resolver that picks the ledger row's model. ChatCompletionProcess owns the
// literal wiring (`resolveAggregateToolModel(this.toolCreditModels)` at its subtractCredits
// call) and has no test harness of its own, so this covers the data contract between the
// two, not that call site.
describe('charging models -> aggregate ledger model', () => {
  it('names the image model when it is the only tool that charged', () => {
    const { builder, toolCreditModels } = makeBuilder();

    builder.settleImageCredits(
      'image_generation',
      quest(),
      { model: ImageModels.FLUX_PRO_1_1, n: 1, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    expect(resolveAggregateToolModel(toolCreditModels)).toBe(ImageModels.FLUX_PRO_1_1);
  });

  it('names nothing once a second tool charges on a different model', () => {
    const { builder, toolCreditModels } = makeBuilder();
    const q = quest();

    builder.settleImageCredits(
      'image_generation',
      q,
      { model: ImageModels.FLUX_PRO_1_1, n: 1, paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );
    builder.settleImageCredits(
      'image_generation',
      q,
      { model: ImageModels.GPT_IMAGE_1_5, n: 1, quality: 'high', size: '1024x1024', paths: [] },
      true,
      null,
      AVAILABLE_MODELS
    );

    expect(toolCreditModels.size).toBe(2);
    expect(resolveAggregateToolModel(toolCreditModels)).toBeUndefined();
  });
});

// A capped cheap-lane turn: its chat skips the credit-velocity caps, but a paid tool charge is ordinary spend.
describe('ToolBuilder.gateImageCredits - paid tools in a cheap-lane turn', () => {
  const data = { model: ImageModels.GPT_IMAGE_1_5, n: 1, quality: 'low', size: '1024x1024' };
  const laneBuilder = (checkPaidToolSpend: (credits: number) => Promise<void>) => {
    const toolCreditsMap = new Map<string, number[]>([['image_generation', [100]]]);
    const deps = {
      user: { id: 'u1', currentCredits: 1_000_000 },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() },
      db: { creditTransactions: {}, usageEvents: { record: vi.fn() } },
      toolCreditsMap,
      toolCreditModels: new Set<string>(),
      checkPaidToolSpend,
    } as unknown as ToolBuilderConfig;
    return new ToolBuilder(deps);
  };

  it("checks the call's estimate plus the turn's committed tool credits as ordinary spend", async () => {
    const check = vi.fn(async () => undefined);
    await laneBuilder(check).gateImageCredits('image_generation', data, true, null, AVAILABLE_MODELS);
    // 18 is the call's round-up estimate (no input image); 100 is a charge this turn already settled.
    expect(check).toHaveBeenCalledWith(118);
  });

  it('includes concurrent estimates and releases a refused estimate', async () => {
    const check = vi.fn(async (credits: number) => {
      if (credits > 118) throw new Error('daily free-tier credit limit');
    });
    const builder = laneBuilder(check);
    const first = builder.gateImageCredits('image_generation', data, true, null, AVAILABLE_MODELS);
    const second = builder.gateImageCredits('image_generation', data, true, null, AVAILABLE_MODELS);
    await expect(first).resolves.toBeUndefined();
    await expect(second).rejects.toThrow(/daily free-tier credit limit/);
    await expect(builder.gateImageCredits('image_generation', data, true, null, AVAILABLE_MODELS)).rejects.toThrow(
      /daily free-tier credit limit/
    );
    expect(check.mock.calls).toEqual([[118], [136], [136]]);
  });

  it('refuses the call when the ordinary cap would be passed', async () => {
    const check = vi.fn(async () => {
      throw new Error('This would pass your daily free-tier credit limit.');
    });
    await expect(
      laneBuilder(check).gateImageCredits('image_generation', data, true, null, AVAILABLE_MODELS)
    ).rejects.toThrow(/daily free-tier credit limit/);
  });
});
