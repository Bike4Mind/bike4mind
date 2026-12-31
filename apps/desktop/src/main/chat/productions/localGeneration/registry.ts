import { localDirectSteps, usableDirectModes, usesLocalTools, type DirectStepModes } from '@shared/directSteps';
import { hyperframesClipGenerator } from './hyperframesClipGenerator';
import { kokoroVoiceoverGenerator } from './kokoroVoiceoverGenerator';
import type { LocalGenerator, LocalGeneratorAvailability, LocalStepKey } from './LocalGenerator';
import { localDiffusionGenerator } from './localDiffusionGenerator';
import { renderedFrameGenerator } from './renderedFrameGenerator';
import { musicGenerator } from './audio/MusicGenerator';
import { soundEffectsGenerator } from './audio/SoundEffectsGenerator';

/**
 * The shipped local generators; for a step, the first whose probe is available is used. Each generator adds one
 * import line and one entry here. Test fakes stay in test files and are passed in as `generators`.
 */
export const localGenerators: LocalGenerator[] = [
  localDiffusionGenerator,
  renderedFrameGenerator,
  hyperframesClipGenerator,
  kokoroVoiceoverGenerator,
  musicGenerator,
  soundEffectsGenerator,
];

export const LOCAL_STEP_KEYS: readonly LocalStepKey[] = ['images', 'clips', 'voiceover', 'music', 'soundEffects'];

export const NO_LOCAL_GENERATOR = 'No local generator for this step is installed yet.';

async function probeSafely(generator: LocalGenerator): Promise<LocalGeneratorAvailability> {
  try {
    return await generator.probe();
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function pickLocalGenerator(
  step: LocalStepKey,
  generators: readonly LocalGenerator[] = localGenerators
): Promise<LocalGenerator | null> {
  for (const generator of generators) {
    if (generator.step === step && (await probeSafely(generator)).available) return generator;
  }
  return null;
}

/** Every step's local availability; an unavailable step carries the first generator's reason. Probes run in parallel. */
export async function probeLocalSteps(
  generators: readonly LocalGenerator[] = localGenerators
): Promise<Record<LocalStepKey, LocalGeneratorAvailability>> {
  const probes = await Promise.all(
    generators.map(async generator => ({ generator, result: await probeSafely(generator) }))
  );
  return Object.fromEntries(
    LOCAL_STEP_KEYS.map(step => {
      const mine = probes.filter(({ generator }) => generator.step === step);
      if (mine.some(({ result }) => result.available)) return [step, { available: true }];
      return [
        step,
        { available: false, reason: mine.find(({ result }) => result.reason)?.result.reason ?? NO_LOCAL_GENERATOR },
      ];
    })
  ) as Record<LocalStepKey, LocalGeneratorAvailability>;
}

/**
 * Why no picture can be made for a production set to Local tools, which never falls back to the cloud; undefined when
 * one can be, or when the cloud makes them. `usable` are the steps that can run here now.
 */
export async function localToolsOff(
  modes: DirectStepModes,
  usable: readonly LocalStepKey[],
  generators: readonly LocalGenerator[] = localGenerators
): Promise<string | undefined> {
  if (!usesLocalTools(modes) || usable.includes('images')) return undefined;
  const reason = ((await probeLocalSteps(generators)).images.reason ?? NO_LOCAL_GENERATOR).trim();
  return `Local tools is chosen and this computer cannot make the pictures: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}`;
}

/**
 * The saved modes with every step no generator can run now put back on the cloud, so it keeps its credit card.
 * Probes nothing when no step is local.
 */
export async function usableLocalModes(
  modes: DirectStepModes,
  generators: readonly LocalGenerator[] = localGenerators
): Promise<DirectStepModes> {
  if (localDirectSteps(modes).length === 0) return {};
  return usableDirectModes(modes, await probeLocalSteps(generators));
}
