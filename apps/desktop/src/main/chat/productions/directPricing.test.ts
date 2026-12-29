import { describe, expect, it, vi } from 'vitest';
import { usdToCredits } from '@bike4mind/common';
import type { ChatModelOption } from '@shared/chat';
import {
  DIRECTOR_INPUT_TOKENS,
  directorHoldCredits,
  directorPricing,
  directorSceneCredits,
  readDirectPricing,
  withSceneRatios,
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

describe('directorSceneCredits', () => {
  it('prices a scene by the model and is null for an unpriced one', () => {
    const { pricing: _drop, ...rest } = opus;
    expect(directorSceneCredits(opus)).toBeGreaterThan(0);
    expect(directorSceneCredits(rest)).toBeNull();
  });
});

describe('withSceneRatios', () => {
  const base = { imageCredits: null, videoModelIds: null, musicModelIds: null };
  const pricing = { ...base, director: directorPricing(opus.id, opus) };
  const scene = (count: number) => withSceneRatios(pricing, count).director!.sceneCredits!;

  it('adds the same for each ratio after the first, well under a second scene', () => {
    expect(scene(1)).toBe(directorSceneCredits(opus));
    expect(scene(3) - scene(1)).toBeCloseTo(2 * (scene(2) - scene(1)));
    expect(scene(2)).toBeGreaterThan(scene(1));
    expect(scene(2)).toBeLessThan(1.5 * scene(1));
  });

  it('leaves an unpriced or absent director as it is', () => {
    expect(withSceneRatios(base, 3)).toEqual(base);
    const unpriced = { ...base, director: directorPricing(opus.id, undefined) };
    expect(withSceneRatios(unpriced, 3)).toEqual(unpriced);
  });
});

describe('directorPricing', () => {
  it('prices a local director at 0', () => {
    expect(directorPricing('local:qwen3:8b', undefined)).toEqual({
      model: 'local:qwen3:8b',
      local: true,
      holdCredits: 0,
      sceneCredits: 0,
      sceneRatioCredits: 0,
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
