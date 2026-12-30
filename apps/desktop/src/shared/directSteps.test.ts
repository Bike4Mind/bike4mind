import { describe, expect, it } from 'vitest';
import {
  directBalanceWarning,
  allLocalDirectModes,
  directEstimate,
  directShotPlan,
  estimateDirectCredits,
  localToolSteps,
  usableDirectModes,
  type DirectLocalSteps,
  type DirectSceneWork,
} from './directSteps';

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
    const pricing = {
      imageCredits: 10,
      videoModelIds: [],
      musicModelIds: [],
      director: { model: 'Local', local: true, holdCredits: 0, priceScale: 0 },
    };
    const cloud = directEstimate(pricing, plan, {});
    expect([...cloud.unavailable].sort()).toEqual(['clips', 'music']);
    const local = directEstimate(pricing, plan, {}, { clips: 'local', music: 'local' });
    expect(local.unavailable.size).toBe(0);
    expect(local.estimate?.partial).toBe(false);
  });
});

describe('the director in the estimate', () => {
  const cloud = { model: 'Claude Opus 5', local: false, holdCredits: 900, priceScale: 1 };

  it('adds the cloud director to a run whose every step is local, so it is not 0', () => {
    expect(estimateDirectCredits({ ...base, steps: {}, modes: ALL_LOCAL, director: cloud })).toEqual({
      credits: 2500,
      partial: false,
    });
  });

  it('prices a local director at 0', () => {
    const local = { model: 'qwen3', local: true, holdCredits: 0, priceScale: 0 };
    expect(estimateDirectCredits({ ...base, steps: {}, modes: ALL_LOCAL, director: local })).toEqual({
      credits: 0,
      partial: false,
    });
  });

  it('calls the estimate partial when the cloud director is unpriced', () => {
    const unpriced = { ...cloud, priceScale: null };
    expect(estimateDirectCredits({ ...base, steps: {}, modes: ALL_LOCAL, director: unpriced })?.partial).toBe(true);
  });

  it('marks a run as partially priced when the director lookup failed', () => {
    const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null };
    expect(directEstimate(pricing, plan, {}, ALL_LOCAL).estimate).toEqual({ credits: 0, partial: true });
  });

  it('carries the director from the pricing', () => {
    const pricing = { imageCredits: 10, videoModelIds: null, musicModelIds: null, director: cloud };
    expect(directEstimate(pricing, plan, {}, ALL_LOCAL).estimate).toEqual({ credits: 2500, partial: false });
  });
});

describe('directBalanceWarning', () => {
  const director = { model: 'Claude Opus 5', local: false, holdCredits: 808, priceScale: 1 };

  it('warns when the balance is below the estimated director hold', () => {
    expect(directBalanceWarning(761, { credits: 808 }, director)).toEqual({
      kind: 'below-director-estimate',
      balance: 761,
      needed: 808,
    });
  });

  it('says a run may run out when the balance covers the start but not the estimate', () => {
    expect(directBalanceWarning(1000, { credits: 2500 }, director)).toEqual({
      kind: 'may-run-out',
      balance: 1000,
      needed: 2500,
    });
  });

  it('warns of nothing when covered, unread, or on a local director', () => {
    expect(directBalanceWarning(5000, { credits: 2500 }, director)).toBeNull();
    expect(directBalanceWarning(null, { credits: 2500 }, director)).toBeNull();
    expect(directBalanceWarning(0, { credits: 0 }, { ...director, local: true, holdCredits: 0 })).toBeNull();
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

describe('local tools', () => {
  const local: DirectLocalSteps = {
    images: { available: true },
    clips: { available: false },
    voiceover: { available: true },
    music: { available: false },
    soundEffects: { available: true },
  };

  it('sets every step this computer can run to local', () => {
    expect(allLocalDirectModes(local)).toEqual({ images: 'local', voiceover: 'local', soundEffects: 'local' });
  });

  it('turns off the optional steps it cannot run and keeps the other choices', () => {
    expect(localToolSteps({ captions: false, voiceover: false }, local)).toEqual({
      captions: false,
      voiceover: false,
      clips: false,
      music: false,
    });
  });
});

describe('the director run by how scenes are made', () => {
  const run = (scenes: DirectSceneWork, ratios: number, shots = 6, priceScale = 1) =>
    estimateDirectCredits({
      ...base,
      plan: { shots, seconds: 15 },
      steps: {},
      modes: ALL_LOCAL,
      director: { model: 'm', local: false, holdCredits: 2279, priceScale },
      scenes,
      ratios,
    })!.credits;

  it.each([
    ['none', 2_500, 2_500],
    ['written', 10_600, 13_300],
    ['template', 4_500, 6_000],
  ] as const)('prices %s scenes in one and three ratios', (scenes, one, three) => {
    expect([run(scenes, 1), run(scenes, 3)]).toEqual([one, three]);
  });

  it('grows a template run only past its planned shots, and follows the model price', () => {
    expect(run('template', 1, 4)).toBe(4_500);
    expect(run('template', 1, 12)).toBe(9_000);
    expect(run('template', 1, 6, 0.6)).toBe(2_700);
  });

  it('plans an ad at the shot count real runs use, and more for a long one', () => {
    expect(directShotPlan('ad_campaign', 15_000)).toEqual({ shots: 6, seconds: 15 });
    expect(directShotPlan('ad_campaign', 45_000).shots).toBe(9);
    expect(directShotPlan('ad_campaign', 120_000).shots).toBe(12);
  });
});
