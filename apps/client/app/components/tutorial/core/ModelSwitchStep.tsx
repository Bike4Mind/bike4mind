import { useEffect, useRef } from 'react';
import { isImageModel } from '@bike4mind/common';
import { useAdvancedAISettings } from '@client/app/components/Session/AISettings/useAdvancedAISettingsStore';
import { useLLM } from '@client/app/contexts/LLMContext';
import type { TutorialStepProps } from '../types';

/**
 * Waits for the user to pick a different chat model. An image model does not count: the follow-up would go to
 * image generation instead of the recorded reply. Only the user's own pick moves the step on: restoring a
 * notebook's pinned model on load changes the model too, but leaves the explicit-selection flag down.
 *
 * While the picker is open the card docks (the picker fills a phone screen) and shows the step's shorter
 * `doneBody`, so it covers less of the list.
 *
 * The picker saves a pick as the default for every new chat. A tour must not change that, so a pick made here is
 * kept as this notebook's pin instead: the prior default goes into `sessionModelOverride`, which is what storage
 * keeps and what leaving the notebook restores (see `selectSessionModel` and `partialize` in LLMContext). That
 * holds however the walk ends, reload included, because the default is never written. The notebook keeps the
 * pick through its server-side `lastUsedModel`.
 *
 * Leaving the step any other way (Skip, a jump, pausing) closes a picker still open, or it would cover the next card.
 * A pick is left alone: the picker closes itself on a pick.
 */
type LLMState = ReturnType<typeof useLLM.getState>;

/** Re-pins a pick the picker saved as the new-chat default (it clears the override) as a notebook-only choice. */
function keepPriorDefault(state: LLMState, prior: LLMState) {
  if (state.sessionModelOverride) return;
  useLLM.setState({
    sessionModelOverride: prior.sessionModelOverride ?? {
      model: prior.model,
      max_tokens: prior.max_tokens,
      temperature: prior.temperature,
      lastUsedTextModel: prior.lastUsedTextModel,
    },
  });
}

export function ModelSwitchStep({ complete, setAnchor, markDone }: TutorialStepProps) {
  const open = useAdvancedAISettings(state => state.showAdvancedSettings);
  useEffect(() => {
    setAnchor(open ? '' : undefined);
    markDone?.(open);
  }, [open, setAnchor, markDone]);

  // The runner hands a fresh `complete` each render; the store listener stays subscribed once.
  const completeRef = useRef(complete);
  useEffect(() => {
    completeRef.current = complete;
  });
  const picked = useRef(false);
  useEffect(
    () =>
      useLLM.subscribe((state, prior) => {
        if (state.model === prior.model || !state.hasExplicitSessionModelSelection) return;
        keepPriorDefault(state, prior);
        if (isImageModel(state.model)) return;
        picked.current = true;
        completeRef.current();
      }),
    []
  );
  useEffect(
    () => () => {
      const settings = useAdvancedAISettings.getState();
      if (!picked.current && settings.showAdvancedSettings) settings.setShowAdvancedSettings(false);
    },
    []
  );

  return null;
}
