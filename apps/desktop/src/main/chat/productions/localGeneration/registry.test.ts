import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalGenerator, LocalStepKey } from './LocalGenerator';
import { musicGenerator } from './audio/MusicGenerator';
import { soundEffectsGenerator } from './audio/SoundEffectsGenerator';

const findHyperframes = vi.fn();
vi.mock('./hyperframesCli', () => ({
  HYPERFRAMES_NOT_INSTALLED: 'The HyperFrames CLI is not installed.',
  findHyperframes,
  forgetHyperframes: vi.fn(),
  runHyperframes: vi.fn(),
}));

const { localImageEndpoint } = await import('./LocalImageEndpointPreference');
const { NO_LOCAL_GENERATOR, localGenerators, localToolsOff, pickLocalGenerator, probeLocalSteps, usableLocalModes } =
  await import('./registry');
const { LOCAL_TOOLS_MODES } = await import('@shared/directSteps');
const { localImageBackendLabel } = await import('./keyFrameBackend');
const { LOCAL_DIFFUSION_ID } = await import('./localDiffusionGenerator');
const { RENDERED_FRAMES_ID } = await import('./renderedFrameGenerator');

// The shipped generators keep probe results for a while; each test starts past that.
let clock = Date.now();
beforeEach(() => {
  clock += 10 * 60_000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  findHyperframes.mockReset();
});

const fake = (id: string, step: LocalStepKey, probe: LocalGenerator['probe']): LocalGenerator => ({
  id,
  step,
  probe,
  generate: vi.fn(),
});

const endpoint = (value: string | null) => vi.spyOn(localImageEndpoint, 'read').mockResolvedValue(value);

describe('local generator registry', () => {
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

  it('says why Local tools can make no picture, and nothing when the cloud or this computer makes them', async () => {
    const probe = vi.fn(async () => ({ available: false, reason: 'no CLI' }));
    const missing = [fake('a', 'images', probe)];
    expect(await localToolsOff(LOCAL_TOOLS_MODES, [], missing)).toMatch(/Local tools is chosen.*: no CLI\.$/);
    probe.mockClear();
    expect(await localToolsOff(LOCAL_TOOLS_MODES, ['images'], missing)).toBeUndefined();
    expect(await localToolsOff({ images: 'local' }, [], missing)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('key-frame backend selection', () => {
  it('ships diffusion ahead of rendered frames for images, then the full combined generator list', () => {
    expect(localGenerators.map(generator => [generator.id, generator.step])).toEqual([
      [LOCAL_DIFFUSION_ID, 'images'],
      [RENDERED_FRAMES_ID, 'images'],
      ['hyperframes-clips', 'clips'],
      ['kokoro-voiceover', 'voiceover'],
      [musicGenerator.id, 'music'],
      [soundEffectsGenerator.id, 'soundEffects'],
    ]);
  });

  it('prefers the local image server when one is set and answering', async () => {
    endpoint('http://127.0.0.1:7860');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]'))
    );
    findHyperframes.mockResolvedValue({ command: 'npx', args: [] });
    expect((await pickLocalGenerator('images'))?.id).toBe(LOCAL_DIFFUSION_ID);
    expect(await localImageBackendLabel()).toBe('your local image server');
  });

  it('renders frames when no server is set', async () => {
    endpoint(null);
    findHyperframes.mockResolvedValue({ command: 'npx', args: [] });
    expect((await pickLocalGenerator('images'))?.id).toBe(RENDERED_FRAMES_ID);
    expect(await localImageBackendLabel()).toBe('rendered frames (HyperFrames)');
  });

  it('renders frames when the set server is down', async () => {
    endpoint('http://127.0.0.1:7860');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('ECONNREFUSED')))
    );
    findHyperframes.mockResolvedValue({ command: 'npx', args: [] });
    expect((await pickLocalGenerator('images'))?.id).toBe(RENDERED_FRAMES_ID);
  });

  it('has no backend when neither is usable', async () => {
    endpoint(null);
    findHyperframes.mockResolvedValue(null);
    expect(await pickLocalGenerator('images')).toBeNull();
    expect(await localImageBackendLabel()).toBeNull();
  });
});
