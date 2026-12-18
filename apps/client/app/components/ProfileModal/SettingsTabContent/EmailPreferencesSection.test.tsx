import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { EmailPreferencesData } from '@client/app/hooks/data/emailPreferences';

const h = vi.hoisted(() => ({
  data: undefined as EmailPreferencesData | undefined,
  status: 'success' as 'success' | 'pending' | 'error',
  enabledArg: undefined as boolean | undefined,
  mutate: vi.fn(),
  impersonating: false,
  emailVerified: true,
}));

vi.mock('@client/app/hooks/data/emailPreferences', () => ({
  useEmailPreferences: (enabled?: boolean) => {
    h.enabledArg = enabled;
    return {
      data: h.status === 'success' ? h.data : undefined,
      isPending: h.status === 'pending',
      isError: h.status === 'error',
    };
  },
  useUpdateEmailPreferences: () => ({ mutate: h.mutate, isPending: false, variables: undefined }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  usePublicConfig: () => ({ data: { supportEmail: 'help@example.com' } }),
}));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (s: { impersonating: boolean }) => unknown) => select({ impersonating: h.impersonating }),
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (s: { currentUser: { emailVerified: boolean } }) => unknown) =>
    select({ currentUser: { emailVerified: h.emailVerified } }),
}));

import EmailPreferencesSection from './EmailPreferencesSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const switchFor = (category: string) =>
  screen.getByTestId(`settings-email-pref-${category}`).querySelector('input') as HTMLInputElement;

describe('EmailPreferencesSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.status = 'success';
    h.impersonating = false;
    h.emailVerified = true;
    h.data = { email: 'me@example.com', unsubscribedCategories: ['marketing' as never], globalUnsubscribe: false };
  });

  it('shows one switch per campaign category, on unless unsubscribed, and account emails always on', () => {
    render(<EmailPreferencesSection />, { wrapper: TestWrapper });

    expect(screen.getByText('Choose which emails Bike4Mind sends to me@example.com.')).toBeInTheDocument();
    expect(switchFor('product_update').checked).toBe(true);
    expect(switchFor('marketing').checked).toBe(false);
    expect(switchFor('newsletter').checked).toBe(true);
    expect(switchFor('announcement').checked).toBe(true);
    expect(switchFor('transactional')).toMatchObject({ checked: true, disabled: true });
    expect(screen.getByText('Always on')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Newsletter emails' })).toBeInTheDocument();
  });

  it('saves a toggle at once, in either direction', () => {
    render(<EmailPreferencesSection />, { wrapper: TestWrapper });

    fireEvent.click(switchFor('newsletter'));
    expect(h.mutate).toHaveBeenCalledWith({ category: 'newsletter', subscribed: false });

    fireEvent.click(switchFor('marketing'));
    expect(h.mutate).toHaveBeenCalledWith({ category: 'marketing', subscribed: true });
  });

  it('after Unsubscribe from All, disables the switches and offers to turn emails back on', () => {
    h.data = { ...h.data!, globalUnsubscribe: true };
    render(<EmailPreferencesSection />, { wrapper: TestWrapper });

    expect(screen.getByText('You unsubscribed from all emails.')).toBeInTheDocument();
    expect(switchFor('newsletter').disabled).toBe(true);
    fireEvent.click(screen.getByTestId('settings-email-prefs-resubscribe-btn'));
    expect(h.mutate).toHaveBeenCalledWith({ globalUnsubscribe: false });
  });

  it.each([
    ['complaint', 'because a message was reported as spam'],
    ['bounce', 'because a message bounced'],
  ] as const)('a suppressed (%s) address is read-only, with no way to turn emails back on', (reason, cause) => {
    h.data = { ...h.data!, globalUnsubscribe: true, suppression: { reason, at: '2026-01-02T00:00:00.000Z' } };
    render(<EmailPreferencesSection />, { wrapper: TestWrapper });

    expect(screen.getByTestId('settings-email-prefs-suppressed')).toHaveTextContent(cause);
    expect(screen.getByTestId('settings-email-prefs-suppressed')).toHaveTextContent('Support: help@example.com');
    expect(screen.queryByTestId('settings-email-prefs-resubscribe-btn')).toBeNull();
    expect(switchFor('newsletter').disabled).toBe(true);
  });

  it('shows loading and error states', () => {
    h.status = 'pending';
    const { unmount } = render(<EmailPreferencesSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-email-prefs-loading')).toBeInTheDocument();
    unmount();

    h.status = 'error';
    render(<EmailPreferencesSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-email-prefs-error')).toHaveTextContent(
      'Could not load your email preferences.'
    );
  });

  it('renders nothing and fetches nothing while impersonating', () => {
    h.impersonating = true;
    const { container } = render(<EmailPreferencesSection />, { wrapper: TestWrapper });
    expect(container).toBeEmptyDOMElement();
    expect(h.enabledArg).toBe(false);
  });

  it('asks an unverified account to verify its email instead of loading the switches', () => {
    h.emailVerified = false;
    render(<EmailPreferencesSection />, { wrapper: TestWrapper });
    expect(h.enabledArg).toBe(false);
    expect(screen.getByTestId('settings-email-prefs-unverified').textContent).toBe(
      'Verify your email to manage email preferences.'
    );
    expect(screen.queryByTestId('settings-email-prefs-list')).toBeNull();
  });
});
