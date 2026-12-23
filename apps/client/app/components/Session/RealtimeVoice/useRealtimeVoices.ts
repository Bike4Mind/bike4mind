import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { DEFAULT_REALTIME_VOICES, useOfferedRealtimeVoices, type RealtimeVoiceOption } from './realtimeVoices';

export const REALTIME_VOICES_QUERY_KEY = ['voice/realtime/voices'] as const;

/**
 * The voices a live call offers this user, as the server filtered them for the agent. Also writes
 * them into useOfferedRealtimeVoices, where the call store reads them as a call starts.
 */
export function useRealtimeVoices(): readonly RealtimeVoiceOption[] {
  const enabled = !!useGetSettingsValue('voiceRealtimeEnabled');
  const { data } = useQuery({
    queryKey: REALTIME_VOICES_QUERY_KEY,
    queryFn: async (): Promise<readonly RealtimeVoiceOption[]> => {
      const res = await api.get<{ voices?: RealtimeVoiceOption[] }>('/api/voice/realtime/voices');
      const voices = res.data.voices;
      return Array.isArray(voices) && voices.length > 0 ? voices : DEFAULT_REALTIME_VOICES;
    },
    enabled,
    staleTime: 5 * 60 * 1000,
    placeholderData: DEFAULT_REALTIME_VOICES,
  });
  const voices = data ?? DEFAULT_REALTIME_VOICES;

  useEffect(() => {
    if (useOfferedRealtimeVoices.getState().voices !== voices) useOfferedRealtimeVoices.getState().setVoices(voices);
  }, [voices]);

  return voices;
}
