import {
  BedrockEmbeddingModel,
  EMBEDDING_MODEL_CATALOG,
  hasKeylessCloudEmbedder,
  isPlaceholderApiKey,
  ModelBackend,
  type EmbeddingModelId,
  type SupportedEmbeddingModel,
} from '@bike4mind/common';

// Model and credential resolution, free of the provider adapters and their SDKs; runtime.ts re-exports it.

export type EmbeddingConfig = {
  openaiApiKey?: string | null;
  voyageApiKey?: string | null;
  ollamaBaseUrl?: string | null;
  geminiApiKey?: string | null;
  cohereModelId?: string;
};
export type EmbeddingKeyTable = {
  openai?: string | null;
  voyageai?: string | null;
  ollama?: string | null;
  gemini?: string | null;
};
export type EmbeddingCredential = 'openai' | 'voyageai' | 'ollama' | 'gemini';
export type ResolvedEmbeddingConfig = { config: EmbeddingConfig; missing: EmbeddingCredential | null };

export const usableEmbeddingApiKey = (raw: string | null | undefined): string | null => {
  const value = raw?.trim();
  return !value || value === 'expired' || isPlaceholderApiKey(value) ? null : value;
};

export const embeddingBackendForModel = (
  model: string
): ModelBackend.OpenAI | ModelBackend.VoyageAI | ModelBackend.Bedrock | ModelBackend.Ollama | ModelBackend.Gemini => {
  if (!Object.hasOwn(EMBEDDING_MODEL_CATALOG, model)) throw new Error(`Unknown embedding model: ${model}`);
  const provider = EMBEDDING_MODEL_CATALOG[model as EmbeddingModelId].provider;
  const backends = {
    openai: ModelBackend.OpenAI,
    voyage: ModelBackend.VoyageAI,
    bedrock: ModelBackend.Bedrock,
    ollama: ModelBackend.Ollama,
    gemini: ModelBackend.Gemini,
  } as const;
  return backends[provider];
};

export const resolveEmbeddingCredentials = (
  provider: ReturnType<typeof embeddingBackendForModel>,
  keys: EmbeddingKeyTable | null | undefined
): ResolvedEmbeddingConfig => {
  if (provider === ModelBackend.Bedrock) return { config: {}, missing: null };
  const mapping = {
    [ModelBackend.OpenAI]: ['openai', 'openaiApiKey'],
    [ModelBackend.VoyageAI]: ['voyageai', 'voyageApiKey'],
    [ModelBackend.Ollama]: ['ollama', 'ollamaBaseUrl'],
    [ModelBackend.Gemini]: ['gemini', 'geminiApiKey'],
  } as const;
  const [credential, field] = mapping[provider];
  const value = credential === 'ollama' ? keys?.ollama?.trim() : usableEmbeddingApiKey(keys?.[credential]);
  return value ? { config: { [field]: value }, missing: null } : { config: {}, missing: credential };
};

/**
 * Only for callers free to choose the model (the admin default). Memento and alternateModelAnn paths are pinned to one
 * vector space and must fail instead. An expired caller key is not "keyless": substituting Titan would query a space
 * the corpus was never written in, so the requested model is kept and the expired-key error stands.
 */
export const resolveEmbeddingWithKeylessFallback = (
  model: SupportedEmbeddingModel,
  keys: EmbeddingKeyTable | null | undefined
): ResolvedEmbeddingConfig & { model: SupportedEmbeddingModel } => {
  const resolution = resolveEmbeddingCredentials(embeddingBackendForModel(model), keys);
  const expiredCallerKey = resolution.missing !== null && keys?.[resolution.missing] === 'expired';
  if (!resolution.missing || resolution.missing === 'ollama' || expiredCallerKey || !hasKeylessCloudEmbedder())
    return { ...resolution, model };
  return { config: {}, missing: null, model: BedrockEmbeddingModel.TITAN_TEXT_EMBEDDINGS_V2 };
};
