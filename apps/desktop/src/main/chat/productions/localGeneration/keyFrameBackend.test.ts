import { describe, expect, it, vi } from 'vitest';
import { rendersLocalScenes } from './keyFrameBackend';
import type { LocalGenerator } from './LocalGenerator';
import { LOCAL_DIFFUSION_ID } from './localDiffusionGenerator';
import { RENDERED_FRAMES_ID } from './renderedFrameGenerator';

const picks = (id: string) => vi.fn(async () => ({ id }) as LocalGenerator);

describe('rendersLocalScenes', () => {
  it('is true only when local key frames would be rendered scenes', async () => {
    expect(await rendersLocalScenes(['images', 'clips'], picks(RENDERED_FRAMES_ID))).toBe(true);
    expect(await rendersLocalScenes(['images'], picks(LOCAL_DIFFUSION_ID))).toBe(false);
    expect(await rendersLocalScenes(['images'], async () => null)).toBe(false);
  });

  it('probes nothing when images run on the cloud', async () => {
    const pick = picks(RENDERED_FRAMES_ID);
    expect(await rendersLocalScenes(['clips'], pick)).toBe(false);
    expect(pick).not.toHaveBeenCalled();
  });
});
