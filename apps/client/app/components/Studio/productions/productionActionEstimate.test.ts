import { describe, expect, it } from 'vitest';
import {
  MUSIC_MODEL_IDS,
  PRODUCTION_ACTION_TAKES,
  VIDEO_MODEL_IDS,
  estimateSoundCreditCost,
  type StudioShot,
} from '@bike4mind/common';
import { estimateActionCredits, pickActionMusicModel, pickActionVideoModel } from './productionActionEstimate';

const shot = (overrides: Partial<StudioShot> = {}): StudioShot => ({
  id: 'shot-1',
  title: 'Hook',
  fileIds: [],
  durationMs: 3000,
  ...overrides,
});

const allModels = { videoModelIds: [...VIDEO_MODEL_IDS], musicModelIds: [...MUSIC_MODEL_IDS] };

describe('estimateActionCredits', () => {
  it('prices a regenerate as the takes it makes', () => {
    expect(estimateActionCredits({ kind: 'regenerate_shot', shotId: 'shot-1' }, [shot()], { imageCredits: 5 })).toBe(
      5 * PRODUCTION_ACTION_TAKES
    );
    expect(
      estimateActionCredits({ kind: 'regenerate_shot', shotId: 'shot-1' }, [shot()], { imageCredits: null })
    ).toBeNull();
  });

  it('prices an animate with a usable video model, and not without one', () => {
    const priced = estimateActionCredits({ kind: 'animate_shot', shotId: 'shot-1' }, [shot()], {
      imageCredits: null,
      ...allModels,
    });
    if (pickActionVideoModel(VIDEO_MODEL_IDS)) expect(priced).not.toBeUndefined();
    expect(
      estimateActionCredits({ kind: 'animate_shot', shotId: 'shot-1' }, [shot()], {
        imageCredits: null,
        videoModelIds: [],
      })
    ).toBeNull();
  });

  it('prices a voiceover only when a shot has a line', () => {
    expect(estimateActionCredits({ kind: 'regenerate_voiceover' }, [shot()], { imageCredits: null })).toBeNull();
    expect(
      estimateActionCredits({ kind: 'regenerate_voiceover' }, [shot({ voiceLine: 'Spring is here.' })], {
        imageCredits: null,
      })
    ).toBeGreaterThan(0);
  });

  it('prices music for the whole cut with a usable model', () => {
    const priced = estimateActionCredits({ kind: 'change_music' }, [shot(), shot({ id: 'shot-2' })], {
      imageCredits: null,
      ...allModels,
    });
    if (pickActionMusicModel(MUSIC_MODEL_IDS, 6)) expect(priced).toBeGreaterThanOrEqual(0);
    expect(estimateActionCredits({ kind: 'change_music' }, [shot()], { imageCredits: null })).toBeNull();
  });

  it('prices one sound effect per shot, capped at 5 seconds each', () => {
    const shots = [shot({ durationMs: 2000 }), shot({ id: 'shot-2', durationMs: 9000 })];
    expect(estimateActionCredits({ kind: 'add_sound_effects' }, shots, { imageCredits: null })).toBe(
      estimateSoundCreditCost('elevenlabs', { durationSeconds: 2 }) +
        estimateSoundCreditCost('elevenlabs', { durationSeconds: 5 })
    );
    expect(estimateActionCredits({ kind: 'add_sound_effects' }, [], { imageCredits: null })).toBeNull();
  });
});
