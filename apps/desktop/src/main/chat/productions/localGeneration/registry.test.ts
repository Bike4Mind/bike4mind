import { describe, expect, it, vi } from 'vitest';
import type { LocalGenerator, LocalStepKey } from './LocalGenerator';
import { NO_LOCAL_GENERATOR, localGenerators, pickLocalGenerator, probeLocalSteps } from './registry';

const fake = (id: string, step: LocalStepKey, probe: LocalGenerator['probe']): LocalGenerator => ({
  id,
  step,
  probe,
  generate: vi.fn(),
});

describe('local generator registry', () => {
  it('ships no generators of its own yet', () => {
    expect(localGenerators).toEqual([]);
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
});
