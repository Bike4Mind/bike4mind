import { useMemo } from 'react';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useChatInput } from '@client/app/hooks/useChatInput';
import {
  estimateNextInputTokens,
  modelCreditEstimate,
  type ModelCreditEstimate,
} from '@client/app/utils/creditEstimate';

/**
 * Admission hold and typical answer cost on the selected model for a chat with no context yet, from
 * the same draft, max_tokens and thinking the composer's AffordableModelOffer prices (SessionBottom),
 * so the welcome card and that banner agree on whether an answer can start. Null until the model is known.
 * `ignoreDraft` prices an empty draft and does not subscribe to it, for a readout that must not move
 * (or re-render) while the user types.
 */
export function useSelectedModelCreditEstimate({
  ignoreDraft = false,
}: { ignoreDraft?: boolean } = {}): ModelCreditEstimate | null {
  const selectedModelId = useLLM(s => s.model);
  const maxTokens = useLLM(s => s.max_tokens);
  const thinking = useLLM(s => s.thinking);
  const draft = useChatInput(s => (ignoreDraft ? '' : s.chatInputValue));
  const { data: models } = useModelInfo();
  return useMemo(() => {
    const selected = models?.find(m => m.id === selectedModelId);
    if (!selected) return null;
    return modelCreditEstimate(selected, estimateNextInputTokens(undefined, draft, selected.id), maxTokens, thinking);
  }, [models, selectedModelId, maxTokens, thinking, draft]);
}
