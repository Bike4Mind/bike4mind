import { describe, expect, it } from 'vitest';
import { DIRECTOR_AD_SHOTS } from '@bike4mind/common';
import { directShotPlan, estimateDirectCredits, pickDirectMusicModel, pickDirectVideoModel } from './directEstimate';

describe('directShotPlan', () => {
  it('plans an ad at the director target and a film by its length', () => {
    expect(directShotPlan('ad_campaign', 20_000)).toEqual({ shots: DIRECTOR_AD_SHOTS, seconds: 20 });
    expect(directShotPlan('short_film', 60_000)).toEqual({ shots: 10, seconds: 60 });
  });
});

describe('model picks', () => {
  it('prefers a real image-to-video model and skips text-only ones', () => {
    expect(pickDirectVideoModel(['test-video', 'flux-3-video', 'gemini-omni-1.1-flash'])).toBe('gemini-omni-1.1-flash');
    expect(pickDirectVideoModel(['flux-3-video', 'not-a-model'])).toBeUndefined();
  });

  it('falls back to the test music model only when nothing else is usable', () => {
    expect(pickDirectMusicModel(['test-music'], 20)).toBe('test-music');
    expect(pickDirectMusicModel([], 20)).toBeUndefined();
  });
});

describe('estimateDirectCredits', () => {
  const plan = { shots: 4, seconds: 20 };
  const base = {
    plan,
    imageCredits: 10,
    videoModel: 'gemini-omni-1.1-flash' as const,
    musicModel: 'music_v2' as const,
  };

  it('costs less with steps turned off', () => {
    const all = estimateDirectCredits({ ...base, steps: {} });
    const fewer = estimateDirectCredits({ ...base, steps: { clips: false, music: false } });
    expect(all?.partial).toBe(false);
    expect(fewer && all && fewer.credits < all.credits).toBe(true);
  });

  it('counts only images and the cheap steps when every optional step is off', () => {
    const off = { clips: false, voiceover: false, music: false, soundEffects: false, captions: false };
    expect(estimateDirectCredits({ ...base, steps: off })).toEqual({ credits: 40, partial: false });
  });

  it.each([{ videoModel: undefined }, { musicModel: undefined }, { videoModel: undefined, musicModel: undefined }])(
    'marks enabled steps partial while their models are unknown: %j',
    models => {
      expect(
        estimateDirectCredits({ ...base, ...models, steps: { voiceover: false, soundEffects: false } })?.partial
      ).toBe(true);
    }
  );

  it('does not invent an estimate when no enabled step can be priced', () => {
    expect(
      estimateDirectCredits({ plan, imageCredits: null, steps: { voiceover: false, soundEffects: false } })
    ).toBeNull();
  });

  it('marks the estimate partial when the image price is unknown', () => {
    expect(estimateDirectCredits({ ...base, imageCredits: null, steps: {} })?.partial).toBe(true);
  });
});
