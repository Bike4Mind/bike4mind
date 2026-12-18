import { describe, expect, it } from 'vitest';
import { directorStepOn, normalizeDirectorSteps, sameDirectorSteps } from './directorSteps';

describe('directorSteps', () => {
  it('treats an unset step as on', () => {
    expect(directorStepOn(undefined, 'music')).toBe(true);
    expect(directorStepOn({ music: false }, 'music')).toBe(false);
  });

  it('spells out every step', () => {
    expect(normalizeDirectorSteps({ captions: false })).toEqual({
      clips: true,
      voiceover: true,
      music: true,
      soundEffects: true,
      captions: false,
    });
  });

  it('compares by meaning, not shape', () => {
    expect(sameDirectorSteps(undefined, { music: true })).toBe(true);
    expect(sameDirectorSteps({}, { music: false })).toBe(false);
  });
});
