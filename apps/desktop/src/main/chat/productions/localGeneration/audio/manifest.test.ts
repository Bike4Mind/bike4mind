import { describe, expect, it } from 'vitest';
import { bundledAudioManifest } from './manifest';

describe('bundled audio manifest', () => {
  it('lists music and sound effects', () => {
    expect(bundledAudioManifest.assets.some(asset => asset.kind === 'music')).toBe(true);
    expect(bundledAudioManifest.assets.some(asset => asset.kind === 'sfx')).toBe(true);
  });

  it('records a redistributable licence and source for every asset', () => {
    for (const asset of bundledAudioManifest.assets) {
      expect(['CC0-1.0', 'Public-Domain']).toContain(asset.license);
      expect(asset.sourceUrl).toMatch(/^https:\/\//);
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
