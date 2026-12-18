// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { DirectorSteps } from '@bike4mind/common';

const models = vi.hoisted(() => ({
  video: undefined as { id: string }[] | undefined,
  music: undefined as { id: string }[] | undefined,
}));
vi.mock('@client/app/hooks/data/videoGenerations', () => ({ useVideoModels: () => ({ data: models.video }) }));
vi.mock('@client/app/hooks/data/musicGenerations', () => ({ useMusicModels: () => ({ data: models.music }) }));
vi.mock('@client/app/components/Session/AISettings/useImageToolPrice', () => ({
  useImageToolPrice: () => ({ credits: 10 }),
}));

import { useDirectEstimate } from './useDirectEstimate';

beforeEach(() => {
  models.video = undefined;
  models.music = undefined;
});

const plan = { shots: 4, seconds: 20 };
const steps: DirectorSteps = { voiceover: false, soundEffects: false };

describe('useDirectEstimate', () => {
  it('marks enabled model costs unknown until both model lists resolve', () => {
    const { result, rerender } = renderHook(() => useDirectEstimate(plan, steps));
    expect(result.current.unavailable.size).toBe(0);
    expect(result.current.estimate).toEqual({ credits: 40, partial: true });

    models.video = [{ id: 'gemini-omni-1.1-flash' }];
    rerender();
    expect(result.current.estimate?.partial).toBe(true);

    models.music = [{ id: 'music_v2' }];
    rerender();
    expect(result.current.estimate?.partial).toBe(false);
    expect(result.current.estimate?.credits).toBeGreaterThan(40);
  });

  it('can fully price explicitly disabled model steps before the lists resolve', () => {
    const { result } = renderHook(() => useDirectEstimate(plan, { ...steps, clips: false, music: false }));
    expect(result.current.estimate).toEqual({ credits: 40, partial: false });
  });
});
