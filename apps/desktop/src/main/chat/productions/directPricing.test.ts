import { describe, expect, it, vi } from 'vitest';
import { usdToCredits } from '@bike4mind/common';
import type { ChatModelOption } from '@shared/chat';
import {
  DIRECTOR_INPUT_TOKENS,
  directorHoldCredits,
  directorPriceScale,
  directorPricing,
  readDirectPricing,
} from './directPricing';

const opus: ChatModelOption = {
  id: 'claude-opus-5',
  name: 'Claude Opus 5',
  backend: 'anthropic',
  maxOutputTokens: 128_000,
  pricing: { 1_000_000: { input: 5 / 1_000_000, output: 25 / 1_000_000 } },
  controls: { maxOutputTokens: { min: 64_000, max: 128_000, step: 1, includesThinking: true, scope: 'request' } },
};

describe('directorHoldCredits', () => {
  it('prices output at the reasoning reservation cap, not the 128K ceiling Desktop sends', () => {
    expect(directorHoldCredits(opus)).toBe(usdToCredits((5 * DIRECTOR_INPUT_TOKENS + 25 * 32_768) / 1_000_000));
  });

  it('prices a model that does not reason inside its output at the 16K cap', () => {
    const plain = {
      ...opus,
      controls: { maxOutputTokens: { min: 1024, max: 128_000, step: 256, scope: 'request' as const } },
    };
    expect(directorHoldCredits(plain)).toBe(usdToCredits((5 * DIRECTOR_INPUT_TOKENS + 25 * 16_384) / 1_000_000));
  });

  it('assumes the reasoning cap when the model has no output control to say otherwise', () => {
    const reasoner = { ...opus, maxOutputTokens: 32_768, controls: {} };
    expect(directorHoldCredits(reasoner)).toBe(usdToCredits((5 * DIRECTOR_INPUT_TOKENS + 25 * 32_768) / 1_000_000));
  });

  it('prices a model with no stated ceiling at the server default output', () => {
    const { maxOutputTokens: _drop, ...rest } = opus;
    expect(directorHoldCredits({ ...rest, controls: {} })).toBe(
      usdToCredits((5 * DIRECTOR_INPUT_TOKENS + 25 * 4096) / 1_000_000)
    );
  });

  it('is null for an unpriced model', () => {
    const { pricing: _drop, ...rest } = opus;
    expect(directorHoldCredits(rest)).toBeNull();
  });
});

describe('directorPriceScale', () => {
  it('is 1 on the measured model, follows the dearer price ratio, and is null when unpriced', () => {
    const { pricing: _drop, ...rest } = opus;
    const cheap = { ...opus, pricing: { 1_000_000: { input: 1 / 1_000_000, output: 10 / 1_000_000 } } };
    expect(directorPriceScale(opus)).toBeCloseTo(1);
    expect(directorPriceScale(cheap)).toBeCloseTo(0.4);
    expect(directorPriceScale(rest)).toBeNull();
  });
});

describe('directorPricing', () => {
  it('prices a local director at 0', () => {
    expect(directorPricing('local:qwen3:8b', undefined)).toEqual({
      model: 'local:qwen3:8b',
      local: true,
      holdCredits: 0,
      priceScale: 0,
    });
  });

  it('names a hosted director and leaves it unpriced without a catalog entry', () => {
    expect(directorPricing('claude-opus-5', opus)).toMatchObject({ model: 'Claude Opus 5', local: false });
    expect(directorPricing('claude-opus-5', undefined).holdCredits).toBeNull();
  });
});

describe('readDirectPricing', () => {
  const sources = {
    imageModels: async () => [],
    videoModels: async () => [],
    musicModels: async () => [],
  };

  it('carries the director model', async () => {
    const pricing = await readDirectPricing({ ...sources, directorModel: async () => ({ id: opus.id, option: opus }) });
    expect(pricing.director).toEqual(directorPricing(opus.id, opus));
  });

  it('leaves the director out and warns when it cannot be read', async () => {
    const warn = vi.fn();
    const pricing = await readDirectPricing(
      { ...sources, directorModel: async () => Promise.reject(new Error('offline')) },
      warn
    );
    expect(pricing.director).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('offline'));
  });
});
