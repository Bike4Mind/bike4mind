import { describe, expect, it } from 'vitest';
import { directEstimate, estimateDirectCredits, usableDirectModes, type DirectLocalSteps } from './directSteps';

const plan = { shots: 4, seconds: 20 };
const base = {
  plan,
  imageCredits: 10,
  videoModel: 'gemini-omni-1.1-flash' as const,
  musicModel: 'music_v2' as const,
};
const ALL_LOCAL = {
  images: 'local',
  clips: 'local',
  voiceover: 'local',
  music: 'local',
  soundEffects: 'local',
} as const;

describe('estimateDirectCredits with local steps', () => {
  it('prices cloud mode exactly as before', () => {
    expect(estimateDirectCredits({ ...base, steps: {}, modes: {} })).toEqual(
      estimateDirectCredits({ ...base, steps: {} })
    );
  });

  it('prices every local step at 0', () => {
    expect(estimateDirectCredits({ ...base, steps: {}, modes: ALL_LOCAL })).toEqual({ credits: 0, partial: false });
  });

  it('takes exactly a local step off the total', () => {
    const off = { clips: false, voiceover: false, music: false, soundEffects: false, captions: false };
    expect(estimateDirectCredits({ ...base, steps: off })).toEqual({ credits: 40, partial: false });
    expect(estimateDirectCredits({ ...base, steps: off, modes: { images: 'local' } })).toEqual({
      credits: 0,
      partial: false,
    });
    const cloud = estimateDirectCredits({ ...base, steps: {} })!;
    const clipsLocal = estimateDirectCredits({ ...base, steps: {}, modes: { clips: 'local' } })!;
    const clipsOff = estimateDirectCredits({ ...base, steps: { clips: false } })!;
    expect(clipsLocal.credits).toBe(clipsOff.credits);
    expect(clipsLocal.credits).toBeLessThan(cloud.credits);
  });

  it('prices a local step with no usable cloud model, rather than calling it partial or unavailable', () => {
    const pricing = { imageCredits: 10, videoModelIds: [], musicModelIds: [] };
    const cloud = directEstimate(pricing, plan, {});
    expect([...cloud.unavailable].sort()).toEqual(['clips', 'music']);
    const local = directEstimate(pricing, plan, {}, { clips: 'local', music: 'local' });
    expect(local.unavailable.size).toBe(0);
    expect(local.estimate?.partial).toBe(false);
  });
});

describe('usableDirectModes', () => {
  it('puts a step this computer cannot run back on the cloud', () => {
    const local: DirectLocalSteps = {
      images: { available: false, reason: 'none' },
      clips: { available: true },
      voiceover: { available: true },
      music: { available: false },
      soundEffects: { available: false },
    };
    expect(usableDirectModes({ images: 'local', clips: 'local', voiceover: 'cloud' }, local)).toEqual({
      clips: 'local',
    });
  });
});
