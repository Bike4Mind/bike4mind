import { api } from '@client/app/contexts/ApiContext';
import type { ModerationReviewUser } from '@bike4mind/common';
import { useQuery } from '@tanstack/react-query';
import { isValidSupportCase } from '@client/shared/supportCase';
import type { AdminFlaggedMessageResponse } from '@client/shared/flaggedMessage';

const ENDPOINT = '/api/admin/moderation-review';

export const TEXT_MODERATION_REVIEW_QUERY_KEY = ['admin-text-moderation-review'];

/** ModerationReviewUser as it arrives over JSON: dates are ISO strings. */
export type TextModerationReviewRow = Omit<ModerationReviewUser, 'createdAt'> & { createdAt: string | null };

/** The text-prompt moderation review list (GET /api/admin/moderation-review). */
export function useTextModerationReview() {
  return useQuery({
    queryKey: TEXT_MODERATION_REVIEW_QUERY_KEY,
    queryFn: async () => (await api.get<{ users: TextModerationReviewRow[] }>(ENDPOINT)).data.users,
  });
}

/**
 * The one quest a moderation hit names (GET /api/admin/moderation-review/[userId]/flagged-message).
 * A support read: the server needs `support:read` and records the read against `supportCase`, so
 * the query runs only once the reviewer has named a valid case.
 */
export function useFlaggedMessage(userId: string, questId: string, supportCase: string | null) {
  return useQuery({
    queryKey: ['admin-flagged-message', userId, questId, supportCase],
    enabled: supportCase !== null && isValidSupportCase(supportCase),
    retry: false,
    queryFn: async () => {
      const params = new URLSearchParams({ questId, supportCase: supportCase ?? '' });
      const url = `${ENDPOINT}/${encodeURIComponent(userId)}/flagged-message?${params.toString()}`;
      return (await api.get<AdminFlaggedMessageResponse>(url)).data;
    },
  });
}
