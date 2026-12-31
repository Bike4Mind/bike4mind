import { ImageModels, ModelInfo } from '@bike4mind/common';
import type { ICompletionBackend } from '@bike4mind/llm-adapters';
import { ModelBackend, ApiKeyType } from '@bike4mind/common';

export interface OperationsModelConfig {
  modelId: string;
  imageModelId: string;
  speechModelId: string;
}

export interface OperationsModelResult {
  llm: ICompletionBackend;
  modelId: string;
  modelInfo: ModelInfo;
  // Null on a deployment with no configured image backend at all (e.g. self-host
  // with no BFL/OpenAI/local-image key) - text-only callers must tolerate this.
  imageLlm: ICompletionBackend | null;
  imageModelId: string | null;
  imageModelInfo: ModelInfo | null;
  speechLlm: ICompletionBackend | null;
  speechModelId: string | null;
  speechModelInfo: ModelInfo | null;
}

export const getApiKeyTypeFromBackend = (backend: ModelBackend): ApiKeyType | null => {
  switch (backend) {
    case ModelBackend.OpenAI:
      return ApiKeyType.openai;
    case ModelBackend.Anthropic:
      return ApiKeyType.anthropic;
    case ModelBackend.Gemini:
      return ApiKeyType.gemini;
    case ModelBackend.BFL:
      return ApiKeyType.bfl;
    case ModelBackend.Ollama:
      return ApiKeyType.ollama;
    case ModelBackend.XAI:
      return ApiKeyType.xai;
    case ModelBackend.Kimi:
      return ApiKeyType.kimi;
    case ModelBackend.DeepSeek:
      return ApiKeyType.deepseek;
    case ModelBackend.SubQ:
      return ApiKeyType.subq;
    case ModelBackend.VoyageAI:
      return ApiKeyType.voyageai;
    // AWS-credentialed backends hold no API key of their own, and local-image is
    // a base URL. Enumerated rather than left to `default` so that adding a
    // ModelBackend is a compile error here: this function's null return is the
    // "no key configured" diagnostic, so a provider that falls through silently
    // loses its error message as well as its key.
    case ModelBackend.Bedrock:
    case ModelBackend.AWS:
    case ModelBackend.LocalImage:
    case ModelBackend.OpenAICompatible:
      return null;
  }
};

/** The operations image model used when the `operationsModel` admin setting names none it can run. */
export const DEFAULT_OPERATIONS_IMAGE_MODEL = ImageModels.FLUX_3_IMAGE_KLEIN;

/** getDefaultImageModel tries these in order before any other image model. */
const OPERATIONS_IMAGE_MODEL_PRIORITY: readonly string[] = [
  DEFAULT_OPERATIONS_IMAGE_MODEL,
  ImageModels.FLUX_PRO_1_1,
  ImageModels.FLUX_KONTEXT_PRO,
  ImageModels.GPT_IMAGE_2,
];

/**
 * Get default image model with fallback priority. `excludeIds` skips models
 * already tried and found unusable (e.g. a backend that failed to construct),
 * so a caller can retry down the priority order instead of stopping at the
 * first candidate that cannot actually run.
 */
export function getDefaultImageModel(
  models: ModelInfo[],
  excludeIds: ReadonlySet<string> | string[] = []
): ModelInfo | undefined {
  const exclude = excludeIds instanceof Set ? excludeIds : new Set(excludeIds);
  for (const id of OPERATIONS_IMAGE_MODEL_PRIORITY) {
    const match = models.find(m => m.id === id);
    if (match && !exclude.has(match.id)) return match;
  }
  return models.find(m => m.type === 'image' && !exclude.has(m.id));
}
