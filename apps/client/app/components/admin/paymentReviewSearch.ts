import { PAYMENT_REVIEW_STATES, type PaymentReviewListQuery, type PaymentReviewState } from '@bike4mind/common';

// The page has no free-text search; query and view are declared only because the list URL state needs them.
export const RADAR_REVIEW_SEARCH_KEYS = {
  query: 'paymentReviewQuery',
  view: 'paymentReviewView',
  filters: { state: 'paymentReviewState' },
} as const;
export const RADAR_REVIEW_TAB_PARAMS = Object.values(RADAR_REVIEW_SEARCH_KEYS.filters);

/** The URL value for a cleared State filter; an absent one means the default, open. */
export const ALL_PAYMENT_REVIEW_STATES = 'all';

const isState = (value: string): value is PaymentReviewState =>
  (PAYMENT_REVIEW_STATES as readonly string[]).includes(value);

export function readPaymentReviewFilters(filters: Record<string, string>): PaymentReviewListQuery {
  const state = filters.state ?? '';
  if (state === ALL_PAYMENT_REVIEW_STATES) return { state: undefined };
  return { state: isState(state) ? state : 'open' };
}
