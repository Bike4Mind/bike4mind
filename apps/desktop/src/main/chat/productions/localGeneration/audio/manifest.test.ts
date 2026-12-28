import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundledAudioManifest, SFX_KINDS } from './manifest';
import { decodeWav, durationOf } from './wav';

const { assets } = bundledAudioManifest;
const effects = assets.filter(asset => asset.kind === 'sfx');
const beds = assets.filter(asset => asset.kind === 'music');
const EFFECTS_DIR = resolve(__dirname, '../../../../../../vendor/local-sfx');

describe('bundled audio manifest', () => {
  it('covers every effect kind and several distinct music moods', () => {
    for (const kind of SFX_KINDS) {
      expect(effects.filter(effect => effect.sfxKind === kind).length, kind).toBeGreaterThanOrEqual(3);
    }
    expect(new Set(beds.map(bed => bed.moods[0])).size).toBeGreaterThanOrEqual(5);
  });

  it('loops each bed inside its own length', () => {
    for (const bed of beds) expect(bed.loopEndSeconds ?? 0, bed.id).toBeLessThan(bed.durationSeconds);
  });

  it('records a redistributable licence and source for every asset', () => {
    for (const asset of assets) {
      expect(['CC0-1.0', 'Public-Domain']).toContain(asset.license);
      expect(asset.sourceUrl).toMatch(/^https:\/\//);
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('ships exactly the effects that have no download url', () => {
    const shipped = effects.filter(effect => !effect.url).map(effect => effect.file);
    expect(readdirSync(EFFECTS_DIR).sort()).toEqual(['LICENSE.txt', ...shipped].sort());
  });

  it.each(effects.filter(effect => !effect.url))('$id is intact, short, audible and not clipped', effect => {
    const bytes = readFileSync(join(EFFECTS_DIR, effect.file));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(effect.sha256);
    const audio = decodeWav(bytes);
    expect(durationOf(audio)).toBeCloseTo(effect.durationSeconds, 2);
    expect(durationOf(audio)).toBeLessThanOrEqual(1.5);
    const peakDb = 20 * Math.log10(audio.samples.reduce((peak, v) => Math.max(peak, Math.abs(v)), 0) / 32768);
    expect(peakDb).toBeGreaterThan(-15);
    expect(peakDb).toBeLessThanOrEqual(-5.9);
  });
});
