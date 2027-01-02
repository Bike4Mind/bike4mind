import { useEffect } from 'react';
import { focusManager, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PaymentReviewList, PaymentReviewListItem, PaymentReviewListQuery } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { adminActionCountsQueryKey } from './adminActionCounts';

const ENDPOINT = '/api/admin/payment-reviews';
export const PAYMENT_REVIEWS_QUERY_KEY = ['admin-payment-reviews'];

/** A review as it arrives over JSON: the dates are ISO strings. */
export type PaymentReviewRow = Omit<PaymentReviewListItem, 'openedAt' | 'closedAt' | 'remindedAt'> & {
  openedAt: string;
  closedAt: string | null;
  remindedAt: string | null;
};

export type PaymentReviewListResponse = Omit<PaymentReviewList, 'data'> & { data: PaymentReviewRow[] };

/**
 * Reviews are decided in Stripe, in another tab, so coming back refetches the list and the admin
 * counts: the review just handled leaves the page and its badge without a reload.
 */
export function usePaymentReviews(query: PaymentReviewListQuery) {
  const queryClient = useQueryClient();
  useEffect(
    () =>
      focusManager.subscribe(focused => {
        if (focused) void queryClient.invalidateQueries({ queryKey: adminActionCountsQueryKey });
      }),
    [queryClient]
  );
  return useQuery({
    queryKey: [...PAYMENT_REVIEWS_QUERY_KEY, query.state ?? null],
    queryFn: async () => (await api.get<PaymentReviewListResponse>(ENDPOINT, { params: query })).data,
    refetchOnWindowFocus: 'always',
  });
}
