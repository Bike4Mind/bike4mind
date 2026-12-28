import { RENDERED_FRAMES_LABEL } from '@shared/directSteps';
import { LOCAL_DIFFUSION_ID } from './localDiffusionGenerator';
import { pickLocalGenerator } from './registry';
import { RENDERED_FRAMES_ID } from './renderedFrameGenerator';

const LABELS: Record<string, string> = {
  [LOCAL_DIFFUSION_ID]: 'your local image server',
  [RENDERED_FRAMES_ID]: RENDERED_FRAMES_LABEL,
};

/** Whether this production's key frames would be rendered scenes, which can show only text, the logo and screenshots. */
export async function rendersLocalScenes(
  localSteps: readonly string[],
  pick: typeof pickLocalGenerator = pickLocalGenerator
): Promise<boolean> {
  if (!localSteps.includes('images')) return false;
  const generator = await pick('images').catch(() => null);
  return generator?.id === RENDERED_FRAMES_ID;
}

/** How the Direct dialog names the key-frame backend local mode would use now; null when none is usable. */
export async function localImageBackendLabel(
  pick: typeof pickLocalGenerator = pickLocalGenerator
): Promise<string | null> {
  const generator = await pick('images').catch(() => null);
  return generator ? (LABELS[generator.id] ?? generator.id) : null;
}
