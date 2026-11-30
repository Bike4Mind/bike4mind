import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getTextModelCost,
  getTurnsCost,
  pricingTierForTokens,
  resolveAppliedRates,
  ModelBackend,
  type ModelInfo,
} from '../models';

const baseModel: ModelInfo = {
  id: 'test-model' as ModelInfo['id'],
  type: 'text',
  name: 'Test Model',
  backend: ModelBackend.OpenAI,
  contextWindow: 200_000,
  max_tokens: 4096,
  pricing: { 200_000: { input: 10 / 1_000_000, output: 30 / 1_000_000 } },
  supportsImageVariation: false,
};

describe('getTextModelCost unpriced-model alarm', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('does not alarm on a priced model', () => {
    const cost = getTextModelCost(baseModel, 100, 50);
    expect(cost).toBeGreaterThan(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('alarms when a model with an empty pricing map settles nonzero usage', () => {
    const unpriced: ModelInfo = { ...baseModel, pricing: {} };
    const cost = getTextModelCost(unpriced, 100, 50);
    expect(cost).toBe(0);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('[UNPRICED_MODEL]');
    expect(String(errorSpy.mock.calls[0][0])).toContain('test-model');
  });

  it('alarms when zero-rate pricing settles nonzero usage without freeToRun', () => {
    const zeroRate: ModelInfo = {
      ...baseModel,
      pricing: { 200_000: { input: 0, output: 0 } },
    };
    getTextModelCost(zeroRate, 100, 50);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('[UNPRICED_MODEL]');
  });

  it('does not alarm on a freeToRun model (local Ollama publishes zero rates deliberately)', () => {
    const free: ModelInfo = {
      ...baseModel,
      freeToRun: true,
      pricing: { 200_000: { input: 0, output: 0 } },
    };
    const cost = getTextModelCost(free, 100, 50);
    expect(cost).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not alarm on zero usage (empty calls are not evidence of a missing price)', () => {
    const unpriced: ModelInfo = { ...baseModel, pricing: {} };
    getTextModelCost(unpriced, 0, 0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('alarms on cache-only usage against an unpriced model', () => {
    const unpriced: ModelInfo = { ...baseModel, pricing: {} };
    getTextModelCost(unpriced, 0, 0, 3000, 500);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe('pricingTierForTokens', () => {
  const tier = (input: number) => ({ input, output: input });
  const tiered = { ...baseModel, pricing: { 50_000: tier(1), 200_000: tier(2) } } as ModelInfo;

  it('picks the smallest tier covering the tokens', () => {
    expect(pricingTierForTokens(tiered, 10_000)).toBe(50_000);
  });

  it('keeps a token count equal to a threshold in that tier', () => {
    expect(pricingTierForTokens(tiered, 50_000)).toBe(50_000);
    expect(pricingTierForTokens(tiered, 50_001)).toBe(200_000);
  });

  it('falls back to the largest tier above every threshold', () => {
    expect(pricingTierForTokens(tiered, 500_000)).toBe(200_000);
  });

  it('returns null for an empty pricing map', () => {
    expect(pricingTierForTokens({ ...baseModel, pricing: {} } as ModelInfo, 100)).toBeNull();
  });
});

const perM = (usd: number) => usd / 1_000_000;

// Two-tier ladders: gpt-5.4 (272K) and a synthetic Gemini-style 200K ladder.
const gpt54 = {
  ...baseModel,
  pricing: {
    272_000: { input: perM(2.5), cache_read: perM(0.25), output: perM(15) },
    1_050_000: { input: perM(5), cache_read: perM(0.5), output: perM(22.5) },
  },
} as ModelInfo;
const geminiPro = {
  ...baseModel,
  backend: ModelBackend.Gemini,
  pricing: {
    200_000: { input: perM(2), output: perM(12) },
    1_048_576: { input: perM(4), output: perM(18) },
  },
} as ModelInfo;

describe('getTurnsCost', () => {
  it('picks the tier on the whole cache-inclusive prompt, not the uncached tail', () => {
    // 300K prompt, 280K of it cached: OpenAI applies the >272K rate to the whole request.
    const turns = [{ inputTokens: 20_000, cacheReadInputTokens: 280_000, outputTokens: 2_000 }];
    expect(getTurnsCost(gpt54, turns)).toBeCloseTo(0.285, 10);
    // The aggregate path picks the tier on the uncached 20K and underbills.
    expect(getTextModelCost(gpt54, 20_000, 2_000, 280_000)).toBeCloseTo(0.15, 10);
  });

  it('prices each tool round-trip on its own prompt instead of the summed total', () => {
    const turn = { inputTokens: 80_000, outputTokens: 1_000 };
    expect(getTurnsCost(geminiPro, [turn, turn, turn])).toBeCloseTo(0.516, 10);
    expect(getTextModelCost(geminiPro, 240_000, 3_000)).toBeCloseTo(1.014, 10);
  });

  it('bills only the turns that cross the threshold at the long rate', () => {
    const turns = [
      { inputTokens: 150_000, outputTokens: 1_000 },
      { inputTokens: 190_000, outputTokens: 1_000 },
      { inputTokens: 230_000, outputTokens: 1_000 },
    ];
    const base = 340_000 * perM(2) + 2_000 * perM(12);
    const long = 230_000 * perM(4) + 1_000 * perM(18);
    expect(getTurnsCost(geminiPro, turns)).toBeCloseTo(base + long, 10);
  });

  it.each([
    [200_000, 'base'],
    [200_001, 'long'],
  ])('keeps a %i-token prompt split across input and cache in the %s tier', (prompt, expected) => {
    const rates = expected === 'base' ? geminiPro.pricing[200_000] : geminiPro.pricing[1_048_576];
    const cached = 50_000;
    const turn = { inputTokens: prompt - cached, cacheReadInputTokens: cached, outputTokens: 0 };
    // This fixture carries no cache_read, so the read bills at that tier's input rate.
    expect(getTurnsCost(geminiPro, [turn])).toBeCloseTo((prompt - cached) * rates.input + cached * rates.input, 12);
  });

  it('counts cache writes toward the tier', () => {
    const turn = { inputTokens: 1_000, cacheCreationInputTokens: 272_000, outputTokens: 0 };
    expect(getTurnsCost(gpt54, [turn])).toBeCloseTo(1_000 * perM(5) + 272_000 * perM(5) * 1.25, 10);
  });

  it('matches getTextModelCost for a single turn under the first threshold', () => {
    const turn = { inputTokens: 5_000, cacheReadInputTokens: 2_000, cacheCreationInputTokens: 300, outputTokens: 700 };
    expect(getTurnsCost(gpt54, [turn])).toBeCloseTo(getTextModelCost(gpt54, 5_000, 700, 2_000, 300), 12);
  });

  it('returns 0 for no turns', () => {
    expect(getTurnsCost(gpt54, [])).toBe(0);
  });

  it('keeps the unpriced-model alarm', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    getTurnsCost({ ...baseModel, pricing: {} }, [{ inputTokens: 100, outputTokens: 10 }]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('[UNPRICED_MODEL]');
    errorSpy.mockRestore();
  });

  it('alarms once when a single turn prices at $0 inside an otherwise priced chain', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const zeroUpperTier = {
      ...baseModel,
      pricing: {
        200_000: { input: perM(2), output: perM(12) },
        1_048_576: { input: 0, output: 0 },
      },
    } as ModelInfo;
    const short = { inputTokens: 1_000, outputTokens: 100 };
    const long = { inputTokens: 250_000, outputTokens: 100 };
    expect(getTurnsCost(zeroUpperTier, [short, long])).toBeCloseTo(getTurnsCost(zeroUpperTier, [short]), 12);
    errorSpy.mockClear();
    getTurnsCost(zeroUpperTier, [short, long]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('[UNPRICED_MODEL]');
    errorSpy.mockRestore();
  });

  it('alarms once, not per turn, for a chain on an unpriced model', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const turn = { inputTokens: 100, outputTokens: 10 };
    getTurnsCost({ ...baseModel, pricing: {} }, [turn, turn, turn]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});

describe('getTextModelCost tierBasisTokens', () => {
  it('picks the tier on the given basis while pricing the given counts', () => {
    expect(getTextModelCost(gpt54, 20_000, 0, 0, 0, 300_000)).toBeCloseTo(20_000 * perM(5), 10);
  });

  it('prices a cached long prompt on the tier its whole prompt falls in', () => {
    // The aggregate fallbacks pass input + cache read + cache write as the basis, which for one
    // request is exactly what getTurnsCost tiers on.
    const [input, cacheRead, cacheWrite, output] = [20_000, 250_000, 10_000, 2_000];
    const cost = getTextModelCost(gpt54, input, output, cacheRead, cacheWrite, input + cacheRead + cacheWrite);

    expect(cost).toBeCloseTo(
      getTurnsCost(gpt54, [
        {
          inputTokens: input,
          cacheReadInputTokens: cacheRead,
          cacheCreationInputTokens: cacheWrite,
          outputTokens: output,
        },
      ]),
      10
    );
    expect(cost).toBeCloseTo(
      input * perM(5) + cacheRead * perM(0.5) + cacheWrite * perM(5) * 1.25 + output * perM(22.5),
      10
    );
  });
});

describe('cache-read default rate', () => {
  const flat = (backend: ModelBackend) =>
    ({ ...baseModel, backend, pricing: { 1_000_000: { input: perM(2), output: perM(8) } } }) as ModelInfo;

  it.each([ModelBackend.Gemini, ModelBackend.XAI])(
    'bills a %s cache read at the input rate when the priced tier publishes no cache_read',
    backend => {
      // The adapter forwards reads off its own literal; a catalog row without cache_read must not
      // turn them into Anthropic's 0.1x discount.
      expect(getTextModelCost(flat(backend), 1_000, 0, 9_000)).toBeCloseTo(10_000 * perM(2), 12);
      expect(
        getTurnsCost(flat(backend), [{ inputTokens: 1_000, cacheReadInputTokens: 9_000, outputTokens: 0 }])
      ).toBeCloseTo(10_000 * perM(2), 12);
    }
  );

  it('keeps the published cache_read when the tier carries one', () => {
    const model = {
      ...flat(ModelBackend.Gemini),
      pricing: { 1_000_000: { input: perM(2), output: perM(8), cache_read: perM(0.2) } },
    } as ModelInfo;
    expect(getTextModelCost(model, 1_000, 0, 9_000)).toBeCloseTo(1_000 * perM(2) + 9_000 * perM(0.2), 12);
  });

  it.each([ModelBackend.Anthropic, ModelBackend.OpenAI])('keeps the 0.1x default for %s', backend => {
    expect(getTextModelCost(flat(backend), 1_000, 0, 9_000)).toBeCloseTo(1_000 * perM(2) + 9_000 * perM(2) * 0.1, 12);
  });
});

describe('off-peak pricing', () => {
  const PEAK = new Date('2026-11-30T02:00:00Z'); // Monday, inside the 01:00-04:00 window
  const OFF_PEAK = new Date('2026-11-30T12:00:00Z');
  const scheduled: ModelInfo = {
    ...baseModel,
    backend: ModelBackend.DeepSeek,
    pricing: { 1_000_000: { input: perM(0.3), output: perM(1.2), cache_read: perM(0.006) } },
    offPeak: { multiplier: 0.5, peakWindows: [{ days: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' }] },
  };
  const turn = { inputTokens: 1_000, outputTokens: 500, cacheReadInputTokens: 2_000, cacheCreationInputTokens: 100 };
  const peakCost = 1_000 * perM(0.3) + 500 * perM(1.2) + 2_000 * perM(0.006) + 100 * perM(0.3) * 1.25;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('halves every rate, cache reads and writes included, outside the peak windows', () => {
    expect(resolveAppliedRates(scheduled, 0, PEAK)).toEqual({
      tierKey: 1_000_000,
      input: perM(0.3),
      output: perM(1.2),
      cacheRead: perM(0.006),
      cacheWrite: perM(0.3) * 1.25,
      offPeakMultiplier: 1,
    });
    const offPeak = resolveAppliedRates(scheduled, 0, OFF_PEAK);
    expect(offPeak?.offPeakMultiplier).toBe(0.5);
    expect(offPeak?.input).toBeCloseTo(perM(0.15), 15);
    expect(offPeak?.output).toBeCloseTo(perM(0.6), 15);
    expect(offPeak?.cacheRead).toBeCloseTo(perM(0.003), 15);
    expect(offPeak?.cacheWrite).toBeCloseTo(perM(0.15) * 1.25, 15);
  });

  it('prices getTextModelCost at its instants, and at the list rate without any', () => {
    vi.useFakeTimers({ now: OFF_PEAK });
    expect(getTextModelCost(scheduled, 1_000, 500, 2_000, 100)).toBeCloseTo(peakCost, 15);
    expect(getTextModelCost(scheduled, 1_000, 500, 2_000, 100, 1_000, 0, OFF_PEAK)).toBeCloseTo(peakCost / 2, 15);
    expect(getTextModelCost(scheduled, 1_000, 500, 2_000, 100, 1_000, 0, [OFF_PEAK, PEAK])).toBeCloseTo(peakCost, 15);
    expect(resolveAppliedRates(scheduled, 0)?.offPeakMultiplier).toBe(1);
  });

  it('prices each turn at the instant it was sent, not when the turns are settled', () => {
    vi.useFakeTimers({ now: OFF_PEAK });

    expect(getTurnsCost(scheduled, [{ ...turn, startedAt: PEAK.getTime() }])).toBeCloseTo(peakCost, 15);
    expect(
      getTurnsCost(scheduled, [
        { ...turn, startedAt: PEAK.getTime() },
        { ...turn, startedAt: OFF_PEAK.getTime() },
      ])
    ).toBeCloseTo(peakCost * 1.5, 15);
    // No send time: the list rate, though the clock reads off-peak.
    expect(getTurnsCost(scheduled, [turn])).toBeCloseTo(peakCost, 15);
  });

  it('prices a turn sent off-peak but answered in a peak window at peak', () => {
    vi.useFakeTimers({ now: OFF_PEAK });
    const sentBeforeWindow = new Date('2026-11-30T00:59:00Z').getTime();

    expect(getTurnsCost(scheduled, [{ ...turn, startedAt: sentBeforeWindow, finishedAt: PEAK.getTime() }])).toBeCloseTo(
      peakCost,
      15
    );
    expect(
      getTurnsCost(scheduled, [{ ...turn, startedAt: OFF_PEAK.getTime(), finishedAt: OFF_PEAK.getTime() + 60_000 }])
    ).toBeCloseTo(peakCost / 2, 15);
  });

  it('prices a turn with an unusable timestamp at the list rate, not at the epoch', () => {
    // The epoch is a Thursday 00:00 UTC, off-peak, so a null coerced to 0 would bill half price here.
    vi.useFakeTimers({ now: OFF_PEAK });
    const unusable = [null, Number.NaN] as unknown as number[];

    for (const startedAt of unusable) {
      expect(getTurnsCost(scheduled, [{ ...turn, startedAt }])).toBeCloseTo(peakCost, 15);
    }
  });

  it('leaves a model without a schedule at its listed rates around the clock', () => {
    const unscheduled: ModelInfo = { ...scheduled, offPeak: undefined };
    expect(resolveAppliedRates(unscheduled, 0, OFF_PEAK)).toEqual(resolveAppliedRates(unscheduled, 0, PEAK));
    expect(resolveAppliedRates(unscheduled, 0, OFF_PEAK)?.input).toBe(perM(0.3));
    expect(resolveAppliedRates(unscheduled, 0, OFF_PEAK)).not.toHaveProperty('offPeakMultiplier');
  });
});
