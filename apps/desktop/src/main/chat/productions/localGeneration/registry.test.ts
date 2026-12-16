import { afterEach, describe, expect, it, vi } from 'vitest';

const findHyperframes = vi.fn();
vi.mock('./hyperframesCli', () => ({ findHyperframes, runHyperframes: vi.fn() }));

const { localImageEndpoint } = await import('./LocalImageEndpointPreference');
const { pickLocalGenerator, localGenerators } = await import('./registry');
const { localImageBackendLabel } = await import('./keyFrameBackend');
const { LOCAL_DIFFUSION_ID } = await import('./localDiffusionGenerator');
const { RENDERED_FRAMES_ID } = await import('./renderedFrameGenerator');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  findHyperframes.mockReset();
});

const endpoint = (value: string | null) => vi.spyOn(localImageEndpoint, 'read').mockResolvedValue(value);

describe('key-frame backend selection', () => {
  it('registers diffusion ahead of rendered frames', () => {
    expect(localGenerators.filter(g => g.step === 'images').map(g => g.id)).toEqual([
      LOCAL_DIFFUSION_ID,
      RENDERED_FRAMES_ID,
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
