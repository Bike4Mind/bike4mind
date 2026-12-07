import type { ModelInfo, ReasoningEffort, UserReasoningEffort } from '@bike4mind/common';
import { reasoningEffortsFor } from '@bike4mind/llm-adapters';

/**
 * The effort a turn names explicitly; undefined leaves it to the complexity auto-classification.
 * A voice turn has a caller waiting in silence, so it runs at the lowest level the model honours,
 * over the user's typed-chat preference.
 */
export function turnReasoningEffort(p: {
  inputMode: 'voice' | undefined;
  userPreference: UserReasoningEffort | null | undefined;
  modelInfo: ModelInfo;
}): ReasoningEffort | undefined {
  if (p.inputMode === 'voice') {
    const lowest = reasoningEffortsFor(p.modelInfo)[0];
    if (lowest) return lowest;
  }
  return p.userPreference && p.userPreference !== 'auto' ? p.userPreference : undefined;
}
