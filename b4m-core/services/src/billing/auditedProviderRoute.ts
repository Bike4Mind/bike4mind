import { ModelBackend, type AdapterFamily, type ModelInfo } from '@bike4mind/common';

export type AuditedProviderBackend = ModelBackend.OpenAI | ModelBackend.Anthropic;

const AUDITED_ADAPTER_FAMILIES: Record<AuditedProviderBackend, readonly AdapterFamily[]> = {
  [ModelBackend.OpenAI]: ['openai-chat', 'openai-responses'],
  [ModelBackend.Anthropic]: ['anthropic-messages'],
};

/**
 * True when a model dispatches straight to OpenAI or Anthropic through an adapter whose usage
 * reporting has been audited. Callers that meter or evaluate exact provider usage gate on this
 * (metered callers also refuse federated shared keys). A model with no adapterFamily routes on
 * its backend alone (see getLlmByModel).
 */
export function isAuditedProviderRoute<T extends Pick<ModelInfo, 'backend' | 'adapterFamily'>>(
  model: T | null | undefined
): model is T & { backend: AuditedProviderBackend } {
  if (model?.backend !== ModelBackend.OpenAI && model?.backend !== ModelBackend.Anthropic) return false;
  return !model.adapterFamily || AUDITED_ADAPTER_FAMILIES[model.backend].includes(model.adapterFamily);
}
