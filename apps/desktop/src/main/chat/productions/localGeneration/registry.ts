import { kokoroVoiceoverGenerator } from './kokoroVoiceoverGenerator';
import type { LocalGenerator, LocalStepKey } from './LocalGenerator';

export const localGenerators: LocalGenerator[] = [kokoroVoiceoverGenerator];

export function pickLocalGenerator(step: LocalStepKey): LocalGenerator | undefined {
  return localGenerators.find(generator => generator.step === step);
}
