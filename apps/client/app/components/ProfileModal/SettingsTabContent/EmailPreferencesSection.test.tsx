import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  prefs: {
    globalUnsubscribe: false,
    unsubscribedCategories: [] as string[],
    suppressed: false,
    categories: ['marketing', 'product_update', 'newsletter', 'announcement'],
  },
  status: 'success' as 'success' | 'pending' | 'error',
  mutate: vi.fn(),
  impersonating: false,
}));

vi.mock('@client/app/hooks/data/emailPreferences', () => ({
  useEmailPreferences: () => ({
    data: h.status === 'success' ? h.prefs : undefined,
    isPending: h.status === 'pending',
    isError: h.status === 'error',
  }),
  useUpdateEmailPreferences: () => ({ mutate: h.mutate, isPending: false }),
}));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (s: { impersonating: boolean }) => unknown) => select({ impersonating: h.impersonating }),
}));

import EmailPreferencesSection from './EmailPreferencesSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);
const renderSection = () =>
  render(
    <TestWrapper>
      <EmailPreferencesSection />
    </TestWrapper>
  );
const sw = (testId: string) => screen.getByTestId(testId) as HTMLInputElement;

describe('EmailPreferencesSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.prefs = {
      globalUnsubscribe: false,
      unsubscribedCategories: [],
      suppressed: false,
      categories: ['marketing', 'product_update', 'newsletter', 'announcement'],
    };
    h.status = 'success';
    h.impersonating = false;
  });

  it('renders one switch per editable category, all on, and none for transactional email', () => {
    renderSection();

    for (const category of h.prefs.categories) {
      expect(sw(`email-preferences-category-${category}-switch`).checked).toBe(true);
    }
    expect(screen.queryByTestId('email-preferences-category-transactional-switch')).toBeNull();
    expect(sw('email-preferences-global-switch').checked).toBe(true);
  });

  it('shows an opted-out category as off and turning newsletter off sends subscribed false', () => {
    h.prefs.unsubscribedCategories = ['marketing'];
    renderSection();

    expect(sw('email-preferences-category-marketing-switch').checked).toBe(false);
    fireEvent.click(sw('email-preferences-category-newsletter-switch'));
    expect(h.mutate).toHaveBeenCalledWith({ category: 'newsletter', subscribed: false });
  });

  it('turning the global switch off sends globalUnsubscribe true', () => {
    renderSection();

    fireEvent.click(sw('email-preferences-global-switch'));
    expect(h.mutate).toHaveBeenCalledWith({ globalUnsubscribe: true });
  });

  it('disables every category while globally unsubscribed', () => {
    h.prefs.globalUnsubscribe = true;
    renderSection();

    expect(sw('email-preferences-global-switch').checked).toBe(false);
    for (const category of h.prefs.categories) {
      expect(sw(`email-preferences-category-${category}-switch`).disabled).toBe(true);
    }
  });

  it('locks the global switch and explains a delivery suppression', () => {
    h.prefs.globalUnsubscribe = true;
    h.prefs.suppressed = true;
    renderSection();

    expect(sw('email-preferences-global-switch').disabled).toBe(true);
    expect(screen.getByTestId('email-preferences-suppressed-note')).toBeTruthy();
  });

  it('renders nothing while impersonating', () => {
    h.impersonating = true;
    const { container } = renderSection();
    expect(container.textContent).toBe('');
  });

  it('shows loading and error states', () => {
    h.status = 'pending';
    const { unmount } = renderSection();
    expect(screen.getByTestId('email-preferences-loading')).toBeTruthy();
    unmount();

    h.status = 'error';
    renderSection();
    expect(screen.getByTestId('email-preferences-error')).toBeTruthy();
  });
});
