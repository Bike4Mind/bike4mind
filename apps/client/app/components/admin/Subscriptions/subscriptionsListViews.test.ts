import { describe, expect, it } from 'vitest';
import { SUBSCRIPTIONS_BUILT_IN_VIEWS, subscriptionsViewEmptyState } from './subscriptionsListViews';

const view = (id: string) => {
  const found = SUBSCRIPTIONS_BUILT_IN_VIEWS.find(v => v.id === id);
  if (!found) throw new Error(`no built-in view ${id}`);
  return found;
};

describe('subscriptionsViewEmptyState', () => {
  it('pluralizes the orphan copy for the Mismatched view', () => {
    expect(subscriptionsViewEmptyState(view('mismatched'), 3)).toEqual({
      title: 'No subscription rows differ from Stripe',
      description: '3 Stripe subscriptions have no record here; see the list above.',
    });
  });

  it('keeps the view copy when there are no orphans', () => {
    expect(subscriptionsViewEmptyState(view('mismatched'), 0)).toBe(view('mismatched').empty);
  });

  it('ignores orphans on other views', () => {
    expect(subscriptionsViewEmptyState(view('paying'), 2)).toBe(view('paying').empty);
  });
});
