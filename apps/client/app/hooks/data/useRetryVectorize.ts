import type { IFabFileDocument } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';

/** What the server writes when it accepts a Retry, for callers holding files outside react-query. */
export const markRetrying = <T extends IFabFileDocument>(file: T): T => ({
  ...file,
  vectorizeFailureCause: null,
  vectorizeRepairAttempts: 0,
  vectorizeRepairAttemptedAt: new Date(),
});

/** Embeds only the chunks a file is missing; unlike useReprocessFile it never re-chunks. */
export function useRetryVectorize() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (fabFileId: string) => {
      await api.post('/api/files/retry-vectorize', { fabFileId });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: fabFileKeys.all });
    },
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
