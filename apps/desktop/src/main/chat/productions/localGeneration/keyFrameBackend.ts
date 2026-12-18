import { LOCAL_DIFFUSION_ID } from './localDiffusionGenerator';
import { pickLocalGenerator } from './registry';
import { RENDERED_FRAMES_ID } from './renderedFrameGenerator';

const LABELS: Record<string, string> = {
  [LOCAL_DIFFUSION_ID]: 'your local image server',
  [RENDERED_FRAMES_ID]: 'rendered frames (HyperFrames)',
};

/** How the Direct dialog names the key-frame backend local mode would use now; null when none is usable. */
export async function localImageBackendLabel(
  pick: typeof pickLocalGenerator = pickLocalGenerator
): Promise<string | null> {
  const generator = await pick('images').catch(() => null);
  return generator ? (LABELS[generator.id] ?? generator.id) : null;
}
