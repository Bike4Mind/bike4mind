import { useEffect } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { retryStalledReply } from '@client/app/utils/sessionsAPICalls';

/** Long enough for the server to act on a request; past it the user may ask again. */
const RETRY_ACK_TIMEOUT_MS = 10_000;

/** Retry for a reply whose model stopped responding. `isRetrying` holds until the stall clears. */
export function useRetryStalledReply(turn: { id?: string; sessionId?: string } | null | undefined, stalled: boolean) {
  const { mutate, reset, isPending, isSuccess } = useMutation({
    mutationFn: ({ sessionId, questId }: { sessionId: string; questId: string }) =>
      retryStalledReply(sessionId, questId),
    onError: () => {
      toast.error('Could not retry the reply. Please try again.');
    },
  });

  useEffect(() => {
    if (!stalled) reset();
  }, [stalled, reset]);

  useEffect(() => {
    if (!isSuccess) return;
    const timer = setTimeout(reset, RETRY_ACK_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [isSuccess, reset]);

  const sessionId = turn?.sessionId;
  const questId = turn?.id;
  return {
    retry: () => {
      if (sessionId && questId) mutate({ sessionId, questId });
    },
    isRetrying: isPending || isSuccess,
  };
}
