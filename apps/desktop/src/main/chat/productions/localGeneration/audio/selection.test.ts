import { describe, expect, it } from 'vitest';
import { bundledAudioManifest, SFX_KINDS, type SfxAsset } from './manifest';
import { parsePromptTags, selectAsset, type SelectOptions } from './selection';

const { assets } = bundledAudioManifest;

const sfx = (prompt: string, options?: SelectOptions, from = assets) =>
  selectAsset(from, 'sfx', parsePromptTags(prompt), options) as SfxAsset;
const music = (prompt: string, seed = '') => selectAsset(assets, 'music', parsePromptTags(prompt), { seed })?.id;

const UNKNOWN = [
  'the runner laces up at dawn',
  'a dashboard fills with numbers',
  'the bottle turns in warm light',
  'two friends share a coffee',
];

describe('sound effect variety', () => {
  it('does not give every prompt without a known keyword the same effect', () => {
    const picks = UNKNOWN.map((prompt, index) => sfx(prompt, { seed: `p1-shot-${index}` }).id);
    expect(new Set(picks).size).toBeGreaterThan(1);
  });

  it('gives the same pick for the same seed and varies it by shot', () => {
    const pick = (shot: number) => sfx('soft transition', { seed: `p1-shot-${shot}` }).id;
    expect(pick(1)).toBe(pick(1));
    const across = Array.from({ length: 20 }, (_, shot) => sfx('a whoosh', { seed: `shot-${shot}` }).id);
    expect(new Set(across).size).toBeGreaterThan(2);
  });

  it('does not repeat an effect until every suitable one is used', () => {
    const used = new Set<string>();
    const suitable = assets.filter(
      asset => asset.kind === 'sfx' && ['click', 'pop', 'keyboard'].includes(asset.sfxKind)
    );
    for (let shot = 0; shot < suitable.length; shot++) {
      const { id } = sfx('kind:click', { seed: `shot-${shot}`, avoid: used });
      expect(used.has(id)).toBe(false);
      used.add(id);
    }
    const all = new Set(assets.map(asset => asset.id));
    expect(sfx('kind:click', { avoid: all }).sfxKind).toBe('click');
  });

  it.each(SFX_KINDS)('falls back to another effect when the library has no %s', kind => {
    const without = assets.filter(asset => asset.kind !== 'sfx' || asset.sfxKind !== kind);
    expect(sfx(`kind:${kind}`, {}, without)).toBeDefined();
  });

  it.each([
    ['a soft whoosh as the title slides in', 'whoosh'],
    ['gentle UI tap on the button', 'click'],
    ['cards popping in one by one', 'pop'],
    ['deep soft impact when the product lands', 'hit'],
    ['warm bell for the logo', 'chime'],
    ['the logo resolves on a clean background', 'chime'],
    ['rising tension before the reveal', 'riser'],
    ['fast typing on a laptop', 'keyboard'],
    ['no whoosh, just a click', 'click'],
    ['kind:ding', 'chime'],
    ['no loud whoosh, just a soft click', 'click'],
    ['not too loud whoosh', 'whoosh'],
    ['soft beep', 'chime'],
    ['a phone ringing', 'chime'],
  ])('reads "%s" as a %s', (prompt, kind) => {
    expect(sfx(prompt).sfxKind).toBe(kind);
  });

  it.each(['a new type of running shoe', 'a promo code on screen'])('does not read "%s" as typing', prompt => {
    for (let shot = 0; shot < 10; shot++) expect(sfx(prompt, { seed: `shot-${shot}` }).sfxKind).not.toBe('keyboard');
  });
});

describe('music variety', () => {
  it.each([
    ['calm, minimal piano', 'calm-moonlit-piano'],
    ['a relaxing ambient bed', 'calm-moonlit-piano'],
    ['warm and hopeful strings', 'warm-forest-strings'],
    ['happy, playful tune', 'upbeat-montage'],
    ['modern tech synths', 'electronic-synthwave'],
    ['energetic dance track', 'energetic-funky-house'],
    ['epic cinematic trailer', 'cinematic-storm'],
    ['modern minimal electronic', 'electronic-synthwave'],
    ['minimal upbeat', 'upbeat-montage'],
  ])('reads "%s" as %s', (prompt, id) => {
    expect(music(prompt)).toBe(id);
  });

  it('varies the bed by production when the prompt names no mood', () => {
    expect(music('something for the ad', 'p1')).toBe(music('something for the ad', 'p1'));
    const picks = Array.from({ length: 20 }, (_, index) => music('something for the ad', `p${index}`));
    expect(new Set(picks).size).toBeGreaterThan(2);
  });
});
