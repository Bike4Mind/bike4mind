import { useQuery } from '@tanstack/react-query';
import type { ModelTrialOffer, ModelTrialResponse } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';

export const MODEL_TRIAL_QUERY_KEY = ['model-trial'] as const;

/** The free try the server offers this account, or null. Never retried: with no answer there is no offer. */
export function useModelTrialOffer(enabled: boolean): ModelTrialOffer | null {
  const { data } = useQuery({
    queryKey: MODEL_TRIAL_QUERY_KEY,
    queryFn: async () => (await api.get<ModelTrialResponse>('/api/model-trial')).data.offer,
    enabled,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  return enabled ? (data ?? null) : null;
}
