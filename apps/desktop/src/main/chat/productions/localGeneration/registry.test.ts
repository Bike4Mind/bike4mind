import { describe, expect, it, vi } from 'vitest';
import type { LocalGenerator, LocalStepKey } from './LocalGenerator';
import { musicGenerator } from './audio/MusicGenerator';
import { soundEffectsGenerator } from './audio/SoundEffectsGenerator';
import { NO_LOCAL_GENERATOR, localGenerators, pickLocalGenerator, probeLocalSteps, usableLocalModes } from './registry';

const fake = (id: string, step: LocalStepKey, probe: LocalGenerator['probe']): LocalGenerator => ({
  id,
  step,
  probe,
  generate: vi.fn(),
});

describe('local generator registry', () => {
  it('ships the full combined generator list', () => {
    expect(localGenerators.map(generator => [generator.id, generator.step])).toEqual([
      ['hyperframes-clips', 'clips'],
      ['kokoro-voiceover', 'voiceover'],
      [musicGenerator.id, 'music'],
      [soundEffectsGenerator.id, 'soundEffects'],
    ]);
  });

  it('picks the first generator for the step whose probe is available', async () => {
    const missing = fake('a', 'voiceover', async () => ({ available: false, reason: 'not installed' }));
    const broken = fake('b', 'voiceover', async () => Promise.reject(new Error('boom')));
    const ready = fake('c', 'voiceover', async () => ({ available: true }));
    const other = fake('d', 'clips', async () => ({ available: true }));
    expect(await pickLocalGenerator('voiceover', [other, missing, broken, ready])).toBe(ready);
    expect(await pickLocalGenerator('music', [other, ready])).toBeNull();
  });

  it('reports every step, with the reason when none is usable', async () => {
    const result = await probeLocalSteps([
      fake('a', 'voiceover', async () => ({ available: false, reason: 'Kokoro not installed' })),
      fake('b', 'clips', async () => ({ available: true })),
      fake('c', 'music', async () => Promise.reject(new Error('library missing'))),
    ]);
    expect(result).toEqual({
      images: { available: false, reason: NO_LOCAL_GENERATOR },
      clips: { available: true },
      voiceover: { available: false, reason: 'Kokoro not installed' },
      music: { available: false, reason: 'library missing' },
      soundEffects: { available: false, reason: NO_LOCAL_GENERATOR },
    });
  });

  it('puts a saved local step back on the cloud once no generator can run it', async () => {
    const probe = vi.fn(async () => ({ available: true }));
    const ready = fake('a', 'clips', probe);
    expect(await usableLocalModes({ clips: 'local', music: 'local' }, [ready])).toEqual({ clips: 'local' });
    expect(await usableLocalModes({ music: 'local' }, [])).toEqual({});
    probe.mockClear();
    expect(await usableLocalModes({}, [ready])).toEqual({});
    expect(probe).not.toHaveBeenCalled();
  });
});
