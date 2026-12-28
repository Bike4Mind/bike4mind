import type { ModelInfo } from '@bike4mind/common';

/**
 * True when requests to this model carry no temperature/top_p/top_k, so those controls show as
 * disabled. The stored values are left alone. An unknown model counts as accepting them.
 */
export const usesDefaultSampling = (modelInfo: Pick<ModelInfo, 'acceptsSamplingParams'> | null | undefined): boolean =>
  modelInfo?.acceptsSamplingParams === false;
