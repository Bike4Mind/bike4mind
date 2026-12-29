import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/app/contexts/ApiContext';
import type {
  ExploreAddablePagesResponse,
  ExploreAudience,
  ExploreSuggestion,
  ExploreSuggestionAction,
  ExploreSuggestionReview,
  ExploreSuggestionsResponse,
} from '@bike4mind/common';

const SUGGESTIONS_KEY = 'explore-suggestions';
const NO_SUGGESTIONS: ExploreSuggestion[] = [];

const suggestionUrl = (artifactId: string) => `/api/explore/suggestions/${encodeURIComponent(artifactId)}`;

/** Suggestions are an extra: when they cannot load nobody is told, and the ones on screen stay. */
async function fetchSuggestions(artifactId: string | null, signal: AbortSignal): Promise<ExploreSuggestion[]> {
  try {
    const params = artifactId ? { artifactId } : undefined;
    const { data } = await api.get<ExploreSuggestionsResponse>('/api/explore/suggestions', { params, signal });
    return data.suggestions ?? [];
  } catch (error) {
    if (!signal.aborted) console.warn('Could not load Explore suggestions', error);
    throw error;
  }
}

/** The caller's own private artifacts worth publishing, for the row on Discover. */
export function useExploreSuggestions({ enabled }: { enabled: boolean }): ExploreSuggestion[] {
  const { data } = useQuery({
    queryKey: [SUGGESTIONS_KEY],
    queryFn: ({ signal }) => fetchSuggestions(null, signal),
    enabled,
  });
  return (enabled && data) || NO_SUGGESTIONS;
}

/** The same question about the artifact someone has open. Asked again for each saved version. */
export function useArtifactSuggestion(artifactId: string, version: number): ExploreSuggestion | null {
  const { data } = useQuery({
    queryKey: [SUGGESTIONS_KEY, artifactId, version],
    queryFn: ({ signal }) => fetchSuggestions(artifactId, signal),
  });
  return data?.[0] ?? null;
}

/** Reads the version that would be published right now. Never cached: what is shown must be what goes out. */
export async function fetchSuggestionReview(artifactId: string): Promise<ExploreSuggestionReview> {
  return (await api.get<ExploreSuggestionReview>(suggestionUrl(artifactId))).data;
}

/** Who finds a page in Explore now. For a page that is already out, which can no longer be reviewed. */
export async function fetchExploreAudience(): Promise<ExploreAudience> {
  return (await api.get<ExploreAddablePagesResponse>('/api/explore/my-pages')).data.audience;
}

const sendAnswer = (artifactId: string, action: ExploreSuggestionAction) =>
  api.post(suggestionUrl(artifactId), { action });

/** Hides a suggestion for good, everywhere, with a way back while the toast shows. */
export function useDismissSuggestion() {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: [SUGGESTIONS_KEY] });

  const { mutate: undo } = useMutation({
    mutationFn: (artifactId: string) => sendAnswer(artifactId, 'undo'),
    onError: () => toast.error("Couldn't undo that. Try again."),
    onSettled: refresh,
  });
  const { mutate: dismiss } = useMutation({
    mutationFn: (artifactId: string) => sendAnswer(artifactId, 'dismiss'),
    onMutate: async artifactId => {
      await queryClient.cancelQueries({ queryKey: [SUGGESTIONS_KEY] });
      queryClient.setQueriesData<ExploreSuggestion[]>({ queryKey: [SUGGESTIONS_KEY] }, shown =>
        shown?.filter(suggestion => suggestion.artifactId !== artifactId)
      );
    },
    onSuccess: (_answer, artifactId) =>
      toast.success("We won't suggest this again", { action: { label: 'Undo', onClick: () => undo(artifactId) } }),
    onError: () => toast.error("Couldn't save that. Try again."),
    onSettled: refresh,
  });
  return dismiss;
}

/** Takes a published artifact out of the suggestions on screen, counts it for the report and reloads them. */
export function useCountPublishedSuggestion() {
  const queryClient = useQueryClient();
  return useCallback(
    async (artifactId: string) => {
      queryClient.setQueriesData<ExploreSuggestion[]>({ queryKey: [SUGGESTIONS_KEY] }, shown =>
        shown?.filter(suggestion => suggestion.artifactId !== artifactId)
      );
      try {
        await sendAnswer(artifactId, 'published');
      } catch (error) {
        // The page exists either way; a count that is lost must not look like a failed publish.
        console.warn('Could not count a published suggestion', error);
      }
      await queryClient.invalidateQueries({ queryKey: [SUGGESTIONS_KEY] });
    },
    [queryClient]
  );
}
