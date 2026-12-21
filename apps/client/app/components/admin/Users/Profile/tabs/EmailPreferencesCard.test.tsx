import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EmailCategory, type EmailPreferencesView } from '@bike4mind/common';
import { ProfileTestWrapper } from '../profileTestUtils';

const mocks = vi.hoisted(() => ({ usePrefs: vi.fn(), onAction: vi.fn() }));
vi.mock('@client/app/hooks/data/adminUserEmailPreferences', () => ({
  useAdminUserEmailPreferences: mocks.usePrefs,
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'admin-1', isAdmin: true } }),
}));

import { EmailPreferencesCard } from './EmailPreferencesCard';

const renderCard = () =>
  render(<EmailPreferencesCard userId="u1" onAction={mocks.onAction} />, { wrapper: ProfileTestWrapper });
const view = (overrides: Partial<EmailPreferencesView> = {}) => ({
  data: { email: 'a@example.com', unsubscribedCategories: [], globalUnsubscribe: false, ...overrides },
});
const resetButton = () => screen.getByTestId('admin-email-prefs-reset-btn');

beforeEach(() => vi.clearAllMocks());

describe('EmailPreferencesCard', () => {
  it('shows a subscribed user with nothing to reset', () => {
    mocks.usePrefs.mockReturnValue(view());
    renderCard();
    expect(screen.getByTestId('user-profile-fact-email-global')).toHaveTextContent('Subscribed');
    expect(screen.getByTestId('user-profile-fact-email-categories')).toHaveTextContent('None');
    expect(screen.getByTestId('user-profile-fact-email-suppression')).toHaveTextContent('None');
    expect(resetButton()).toBeDisabled();
    expect(screen.getByTestId('admin-email-prefs-reset-hint')).toHaveTextContent('Nothing to reset');
  });

  it('lists unsubscribed categories and opens the reset dialog', () => {
    mocks.usePrefs.mockReturnValue(
      view({
        globalUnsubscribe: true,
        unsubscribedAt: new Date('2026-11-02T10:00:00Z'),
        unsubscribedCategories: [EmailCategory.NEWSLETTER],
      })
    );
    renderCard();
    expect(screen.getByTestId('user-profile-fact-email-global')).toHaveTextContent('Unsubscribed');
    expect(screen.getByTestId('user-profile-fact-email-global')).toHaveTextContent('since');
    expect(screen.getByTestId('user-profile-fact-email-categories')).toHaveTextContent('Newsletter');
    fireEvent.click(resetButton());
    expect(mocks.onAction).toHaveBeenCalledWith('emailPreferences');
  });

  it('disables the reset for a suppressed address', () => {
    mocks.usePrefs.mockReturnValue(
      view({ globalUnsubscribe: true, suppression: { reason: 'complaint', at: new Date('2026-11-02T10:00:00Z') } })
    );
    renderCard();
    expect(screen.getByTestId('user-profile-fact-email-suppression')).toHaveTextContent('Reported as spam on');
    expect(resetButton()).toBeDisabled();
    expect(screen.getByTestId('admin-email-prefs-reset-hint')).toHaveTextContent('Address is suppressed');
  });

  it('says so when the user has no email', () => {
    mocks.usePrefs.mockReturnValue({ data: null });
    renderCard();
    expect(screen.getByTestId('user-profile-email-preferences-card')).toHaveTextContent('No email address');
    expect(screen.queryByTestId('admin-email-prefs-reset-btn')).not.toBeInTheDocument();
  });

  it('retries after a failed load', () => {
    const refetch = vi.fn();
    mocks.usePrefs.mockReturnValue({ isError: true, refetch });
    renderCard();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(refetch).toHaveBeenCalled();
  });
});
