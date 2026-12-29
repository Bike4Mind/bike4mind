import { useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';

/**
 * A voice in the configured ElevenLabs workspace. Both voice pickers use
 * this catalog. A B4M voice agent stores the selected voice in `elevenLabsVoiceId`.
 */
export interface ElevenLabsVoice {
  id: string;
  name: string;
  labels: Record<string, string>;
  previewUrl?: string;
}

interface VoicesResponse {
  voices: ElevenLabsVoice[];
}

export function useElevenLabsVoices({ admin = false }: { admin?: boolean } = {}) {
  const url = admin ? '/api/admin/voice-agents/voices' : '/api/voice/v2/voices';
  return useQuery({
    queryKey: [admin ? 'admin/voice-agents/voices' : 'voice-v2/voices'],
    queryFn: async (): Promise<ElevenLabsVoice[]> => {
      const res = await api.get<VoicesResponse>(url);
      return res.data.voices;
    },
    // Cache tab switches briefly. The server keeps its own 15-minute catalog cache.
    staleTime: 5 * 60 * 1000,
  });
}
