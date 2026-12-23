import type { IFabFileDocument } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';
import { getVectorRepairState, type VectorRepairState } from '@client/app/utils/vectorRepairState';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';

const REPAIR_POLL_MS = 3000;

/**
 * The repair state of a row whose file object is held outside react-query (the workbench store), where
 * it goes stale. A file that looks short of vectors is re-read on mount and polled while a run is on.
 */
export function useCurrentRepairState(file: IFabFileDocument): VectorRepairState | null {
  const stored = getVectorRepairState(file);
  const { data } = useQuery({
    queryKey: fabFileKeys.doc(file.id),
    queryFn: () => getFabFileByIdFromServer(file.id),
    enabled: !!stored,
    refetchOnMount: 'always',
    refetchInterval: query =>
      query.state.data && getVectorRepairState(query.state.data) === 'repairing' ? REPAIR_POLL_MS : false,
  });
  return stored && data ? getVectorRepairState(data) : stored;
}

/** Embeds only the chunks a file is missing; unlike useReprocessFile it never re-chunks. */
export function useRetryVectorize() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (fabFileId: string) => {
      await api.post('/api/files/retry-vectorize', { fabFileId });
    },
    // Returned so the button stays disabled until the refetched file says it is running.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: fabFileKeys.all }),
    onError: error => {
      console.error(error);
      toast.error(
        isAxiosError(error) && error.response?.status === 429
          ? "You've reached the hourly upload limit. Try again later."
          : "Couldn't start the retry. Try again."
      );
    },
  });
}
