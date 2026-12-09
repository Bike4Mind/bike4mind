import {
  SUBSCRIPTION_STATUS_FILTERS,
  type AdminSubscriptionsSummary,
  type SubscriptionStatusFilter,
} from '@bike4mind/server-utils/app/utils/adminSubscriptionsFilter';
import { matchSavedView, type SavedViewValues } from '../shared/matchSavedView';
import {
  CLEARED_FILTER_PARAMS,
  PAYING_FILTERS,
  SUBSCRIPTIONS_FILTER_KEYS,
  type SubscriptionsListParams,
  type SubscriptionsListView,
} from './subscriptionsTabSearch';

export type SubscriptionsBuiltInView = {
  id:
    | 'paying'
    | 'pastDue'
    | 'mismatched'
    | 'canceling'
    | 'comped'
    | 'churned'
    | 'all'
    | 'payingNoRecorded'
    | 'cancelingRecent';
  label: string;
  /** The filters the view applies on top of a cleared filter set. */
  filters: Partial<SubscriptionsListView>;
  /** Shown when the view itself is empty: positive copy, with "View all subscriptions" as the next step. */
  empty: { title: string; description: string };
};

/** Tab counts by view: the summary's views, plus All and Canceling read off filtered summary totals. */
export type SubscriptionsViewCounts = AdminSubscriptionsSummary['views'] & {
  all: number;
  canceling: number;
  payingNoRecorded?: number;
  cancelingRecent?: number;
};

const NOT_TERMINAL: SubscriptionStatusFilter[] = SUBSCRIPTION_STATUS_FILTERS.filter(
  status => status !== 'canceled' && status !== 'incomplete_expired'
);

/**
 * Must stay in sync with viewConditions in packages/server-utils/src/admin/subscriptionsList/subscriptionViewConditions.ts,
 * whose counts label these tabs, and with the views table in docs/admin-subscriptions-spec.md 5.1.
 */
export const SUBSCRIPTIONS_BUILT_IN_VIEWS: readonly SubscriptionsBuiltInView[] = [
  {
    id: 'payingNoRecorded',
    label: 'Paying, no recorded usage (28d)',
    filters: { usageCohort: 'payingNoRecorded' },
    empty: {
      title: 'No matching observations',
      description: 'New subscriptions and unknown or incomplete history are excluded, not treated as inactive.',
    },
  },
  {
    id: 'cancelingRecent',
    label: 'Canceling, recent usage (28d)',
    filters: { usageCohort: 'cancelingRecent' },
    empty: {
      title: 'No matching observations',
      description:
        'Only paid-standing subscriptions with a scheduled cancellation and recorded successful usage are included.',
    },
  },
  {
    id: 'paying',
    label: 'Paying',
    filters: PAYING_FILTERS,
    empty: { title: 'No paying subscriptions yet', description: 'Paid plans appear here once someone checks out.' },
  },
  {
    id: 'pastDue',
    label: 'Past due',
    filters: { status: ['past_due', 'unpaid', 'incomplete'] },
    empty: { title: 'Nobody is past due', description: 'Every Stripe renewal has gone through.' },
  },
  {
    id: 'mismatched',
    label: 'Mismatched',
    filters: { mismatch: 'yes' },
    empty: { title: 'Nothing is out of sync', description: 'Stripe and Mongo agree on every subscription.' },
  },
  {
    id: 'canceling',
    label: 'Canceling',
    filters: { cancel: 'scheduled' },
    empty: { title: 'No cancellations scheduled', description: 'Nobody has asked to cancel at the end of a period.' },
  },
  {
    id: 'comped',
    label: 'Comped',
    filters: { source: 'admin_grant', status: NOT_TERMINAL },
    empty: { title: 'No comped plans', description: 'Plans an admin grants without billing appear here.' },
  },
  {
    id: 'churned',
    label: 'Churned (30 days)',
    filters: { status: ['canceled'], cancel: 'last30' },
    empty: {
      title: 'No cancellations in the last 30 days',
      description: 'Canceled subscriptions appear here for 30 days after the cancellation was requested.',
    },
  },
  {
    id: 'all',
    label: 'All',
    filters: {},
    empty: { title: 'No subscriptions yet', description: 'Paid plans appear here once someone checks out.' },
  },
];

/** The patch that opens a view: every filter cleared, then the view's own. */
export const applySubscriptionsView = (view: SubscriptionsBuiltInView): Partial<SubscriptionsListParams> => ({
  ...CLEARED_FILTER_PARAMS,
  ...view.filters,
});

const filterValues = (view: Partial<SubscriptionsListView>): SavedViewValues =>
  Object.fromEntries(
    SUBSCRIPTIONS_FILTER_KEYS.map(key => {
      const value = view[key];
      return [key, Array.isArray(value) && value.length === 0 ? undefined : value];
    })
  );

/** The built-in view the current filters are exactly, if any. Sort and page size are not compared. */
export function activeSubscriptionsView(params: SubscriptionsListView): SubscriptionsBuiltInView | undefined {
  return matchSavedView(SUBSCRIPTIONS_BUILT_IN_VIEWS, filterValues(params), view => filterValues(view.filters));
}

export const stripeSubscriptionsHave = (count: number) =>
  `${count} Stripe ${count === 1 ? 'subscription has' : 'subscriptions have'}`;

/**
 * The copy for an empty view. Stripe orphans have no row, so an empty Mismatched list can still sit under
 * the orphan callout; it must not then claim everything agrees.
 */
export function subscriptionsViewEmptyState(
  view: SubscriptionsBuiltInView,
  orphanStripe: number
): SubscriptionsBuiltInView['empty'] {
  if (view.id !== 'mismatched' || orphanStripe === 0) return view.empty;
  return {
    title: 'No subscription rows differ from Stripe',
    description: `${stripeSubscriptionsHave(orphanStripe)} no record here; see the list above.`,
  };
}
