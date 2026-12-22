// @vitest-environment jsdom
import React from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { EmailCategory } from '@bike4mind/common';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api }));
vi.mock('@client/app/hooks/data/settings', () => ({
  usePublicConfig: () => ({ data: { supportEmail: 'help@example.com' } }),
}));

/** Stand-in for Tanstack's createLink: renders the wrapped component with an href built from to+search. */
vi.mock('@tanstack/react-router', () => ({
  createLink:
    (Component: React.ComponentType<Record<string, unknown>>) =>
    ({
      to,
      search,
      ...props
    }: {
      to: string;
      search?: Record<string, string>;
      children: ReactNode;
      [key: string]: unknown;
    }) => <Component href={`${to}${search ? `?${new URLSearchParams(search).toString()}` : ''}`} {...props} />,
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

/** Mirrors a page load: router.tsx takes the token off the address at module load, then the page renders. */
async function openLink(url: string) {
  window.history.replaceState(null, '', url);
  const { captureEmailLinkToken } = await import('@client/app/utils/emailLinkToken');
  captureEmailLinkToken();
  const { default: UnsubscribePage } = await import('./unsubscribe');
  render(<UnsubscribePage />, { wrapper: TestWrapper });
}

const PREFERENCES = {
  email: 'reader@example.com',
  preferences: { unsubscribedCategories: [], globalUnsubscribe: false },
  categories: [],
  canResubscribe: true,
};

const PREFERENCES_WITH_CATEGORY = { ...PREFERENCES, categories: [EmailCategory.MARKETING] };

const LOAD_FALLBACK = 'Failed to load preferences. The link may be invalid or expired.';
const UPDATE_FALLBACK = 'Failed to update preferences';

/** getServerErrorField reads this through axios's own isAxiosError guard, so the flag is required. */
const serverRejection = (data: Record<string, unknown>, status = 400) => ({
  isAxiosError: true,
  response: { status, data },
});

/** The shared envelope the API sends for a thrown BadRequestError: the reason is in `error`. */
const envelope = (error: string) => ({ name: 'BadRequestError', error });

/** Raw text a server fault can put in `error`; the page must not show it. */
const SERVER_FAULT_TEXT = 'MongoServerError: connection refused';

const withServerFaultText = [
  ['a 500 that carries an error field', serverRejection({ name: 'MongoServerError', error: SERVER_FAULT_TEXT }, 500)],
  ['a 503 that carries an error field', serverRejection({ name: 'MongoServerError', error: SERVER_FAULT_TEXT }, 503)],
  ['a response with no status', { isAxiosError: true, response: { data: { error: SERVER_FAULT_TEXT } } }],
] as const;

describe('UnsubscribePage', () => {
  beforeEach(() => {
    api.get.mockReset().mockResolvedValue({ data: PREFERENCES });
  });

  afterEach(() => {
    vi.resetModules();
  });

  it.each([
    ['fragment', '/email/unsubscribe#token=frag-token', 'frag-token'],
    ['legacy query', '/email/unsubscribe?token=query-token', 'query-token'],
  ])('sends the %s token in a header and strips it from the address', async (_form, url, token) => {
    await openLink(url);

    expect(await screen.findByText(/reader@example\.com/)).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/api/email/unsubscribe', { headers: { 'x-unsubscribe-token': token } });
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/email/unsubscribe');
  });

  it('explains a missing token without calling the API', async () => {
    await openLink('/email/unsubscribe');

    expect(await screen.findByText(/No unsubscribe token provided/)).toBeTruthy();
    expect(api.get).not.toHaveBeenCalled();
  });

  describe('when loading the preferences fails', () => {
    it("shows the server's reason from the error envelope", async () => {
      api.get.mockRejectedValue(serverRejection(envelope('Invalid or expired token')));

      await openLink('/email/unsubscribe#token=bad-token');

      expect(await screen.findByText('Invalid or expired token')).toBeTruthy();
      expect(screen.queryByText(LOAD_FALLBACK)).toBeNull();
    });

    it.each([
      ['has no error field', serverRejection({ name: 'InternalServerError' }, 500)],
      ['has a non-string error field', serverRejection({ error: { code: 7 } }, 500)],
      ['never got a response', { isAxiosError: true, message: 'Network Error' }],
      ['is not an axios error', new Error('boom')],
    ])('keeps the generic text when the failure %s', async (_case, rejection) => {
      api.get.mockRejectedValue(rejection);

      await openLink('/email/unsubscribe#token=bad-token');

      expect(await screen.findByText(LOAD_FALLBACK)).toBeTruthy();
    });
  });

  describe('when loading the preferences fails on the server', () => {
    it.each(withServerFaultText)('keeps the generic text for %s', async (_case, rejection) => {
      api.get.mockRejectedValue(rejection);

      await openLink('/email/unsubscribe#token=bad-token');

      expect(await screen.findByText(LOAD_FALLBACK)).toBeTruthy();
      expect(screen.queryByText(SERVER_FAULT_TEXT)).toBeNull();
    });
  });

  describe('when an update fails', () => {
    beforeEach(() => {
      api.get.mockReset().mockResolvedValue({ data: PREFERENCES_WITH_CATEGORY });
      api.post.mockReset();
    });

    it("shows the server's reason when unsubscribing from one category fails", async () => {
      api.post.mockRejectedValue(serverRejection(envelope('Category cannot be changed')));
      await openLink('/email/unsubscribe#token=good-token');

      fireEvent.click(await screen.findByTestId('unsubscribe-marketing'));

      expect(await screen.findByText('Category cannot be changed')).toBeTruthy();
      expect(screen.queryByText(UPDATE_FALLBACK)).toBeNull();
      expect(api.post).toHaveBeenCalledWith(
        '/api/email/unsubscribe',
        { category: EmailCategory.MARKETING },
        { headers: { 'x-unsubscribe-token': 'good-token' } }
      );
    });

    it("shows the server's reason when unsubscribing from everything fails", async () => {
      api.post.mockRejectedValue(serverRejection(envelope('Token already used')));
      await openLink('/email/unsubscribe#token=good-token');

      fireEvent.click(await screen.findByTestId('global-unsubscribe'));

      expect(await screen.findByText('Token already used')).toBeTruthy();
      expect(screen.queryByText(UPDATE_FALLBACK)).toBeNull();
      expect(api.post).toHaveBeenCalledWith(
        '/api/email/unsubscribe',
        { globalUnsubscribe: true },
        { headers: { 'x-unsubscribe-token': 'good-token' } }
      );
    });

    it.each([
      [
        'unsubscribe-marketing',
        'a response with no error field',
        serverRejection({ name: 'InternalServerError' }, 500),
      ],
      ['unsubscribe-marketing', 'a non-axios error', new Error('boom')],
      ['global-unsubscribe', 'a response with no error field', serverRejection({ name: 'InternalServerError' }, 500)],
      ['global-unsubscribe', 'a non-axios error', new Error('boom')],
    ])('keeps the generic text when %s fails with %s', async (testId, _case, rejection) => {
      api.post.mockRejectedValue(rejection);
      await openLink('/email/unsubscribe#token=good-token');

      fireEvent.click(await screen.findByTestId(testId));

      expect(await screen.findByText(UPDATE_FALLBACK)).toBeTruthy();
    });

    it.each(
      ['unsubscribe-marketing', 'global-unsubscribe'].flatMap(testId =>
        withServerFaultText.map(([label, rejection]) => [testId, label, rejection] as const)
      )
    )('keeps the generic text when %s fails with %s', async (testId, _case, rejection) => {
      api.post.mockRejectedValue(rejection);
      await openLink('/email/unsubscribe#token=good-token');

      fireEvent.click(await screen.findByTestId(testId));

      expect(await screen.findByText(UPDATE_FALLBACK)).toBeTruthy();
      expect(screen.queryByText(SERVER_FAULT_TEXT)).toBeNull();
    });

    it("still shows the server's success message", async () => {
      api.post.mockResolvedValue({
        data: { success: true, message: 'You have been unsubscribed from marketing emails' },
      });
      await openLink('/email/unsubscribe#token=good-token');

      fireEvent.click(await screen.findByTestId('unsubscribe-marketing'));

      expect(await screen.findByText('You have been unsubscribed from marketing emails')).toBeTruthy();
      await waitFor(() => expect(screen.queryByTestId('unsubscribe-marketing')).toBeNull());
    });
  });

  describe('category labels', () => {
    const allCategories = {
      ...PREFERENCES,
      categories: [
        EmailCategory.MARKETING,
        EmailCategory.PRODUCT_UPDATE,
        EmailCategory.NEWSLETTER,
        EmailCategory.ANNOUNCEMENT,
        EmailCategory.TRANSACTIONAL,
      ],
    };

    it('names each category with the shared label and description, and never offers account emails', async () => {
      api.get.mockResolvedValue({ data: allCategories });
      await openLink('/email/unsubscribe#token=good-token');

      expect(await screen.findByText('Product updates')).toBeTruthy();
      expect(screen.getByText('New features and changes to the product')).toBeTruthy();
      expect(screen.getByText('The newsletter: product news, tips and highlights')).toBeTruthy();
      expect(screen.queryByText('Weekly digest and curated content')).toBeNull();
      expect(screen.queryByTestId('unsubscribe-transactional')).toBeNull();
      expect(
        screen.getByText(/Account emails \(sign-in codes, receipts and account notices\) are always sent\./)
      ).toBeTruthy();
    });

    it("lists the email's own category first and marks it", async () => {
      api.get.mockResolvedValue({ data: { ...allCategories, category: EmailCategory.NEWSLETTER } });
      await openLink('/email/unsubscribe#token=good-token');

      await screen.findByTestId('unsubscribe-this-email-chip');
      const buttons = screen.getAllByTestId(/^unsubscribe-(marketing|product_update|newsletter|announcement)$/);
      expect(buttons[0].getAttribute('data-testid')).toBe('unsubscribe-newsletter');
      expect(screen.getAllByTestId('unsubscribe-this-email-chip')).toHaveLength(1);
    });

    it('marks nothing when the campaign behind the link is gone', async () => {
      api.get.mockResolvedValue({ data: allCategories });
      await openLink('/email/unsubscribe#token=good-token');

      await screen.findByText('Product updates');
      expect(screen.queryByTestId('unsubscribe-this-email-chip')).toBeNull();
    });
  });

  describe('re-subscribe', () => {
    const TOKEN_HEADER = { headers: { 'x-unsubscribe-token': 'good-token' } };

    beforeEach(() => {
      api.post.mockReset();
    });

    it('swaps an unsubscribed row to Re-subscribe and posts the re-subscribe', async () => {
      api.get.mockReset().mockResolvedValue({
        data: {
          ...PREFERENCES_WITH_CATEGORY,
          preferences: { ...PREFERENCES.preferences, unsubscribedCategories: [EmailCategory.MARKETING] },
        },
      });
      api.post.mockResolvedValue({ data: { success: true, message: "You're re-subscribed to Marketing." } });
      await openLink('/email/unsubscribe#token=good-token');

      expect(await screen.findByTestId('unsubscribed-chip-marketing')).toBeTruthy();
      expect(screen.queryByTestId('unsubscribe-marketing')).toBeNull();
      fireEvent.click(screen.getByTestId('resubscribe-marketing'));

      expect(await screen.findByText("You're re-subscribed to Marketing.")).toBeTruthy();
      expect(api.post).toHaveBeenCalledWith(
        '/api/email/unsubscribe',
        { category: EmailCategory.MARKETING, action: 'resubscribe' },
        TOKEN_HEADER
      );
      await waitFor(() => expect(screen.getByTestId('unsubscribe-marketing')).toBeTruthy());
      expect(screen.queryByTestId('unsubscribed-chip-marketing')).toBeNull();
    });

    it('offers a way back after Unsubscribe from All, returning to the category list', async () => {
      api.get.mockReset().mockResolvedValue({
        data: { ...PREFERENCES_WITH_CATEGORY, preferences: { ...PREFERENCES.preferences, globalUnsubscribe: true } },
      });
      api.post.mockResolvedValue({
        data: { success: true, message: "You're subscribed again. Choose which emails you get below." },
      });
      await openLink('/email/unsubscribe#token=good-token');

      fireEvent.click(await screen.findByTestId('global-resubscribe'));

      expect(await screen.findByText("You're subscribed again. Choose which emails you get below.")).toBeTruthy();
      expect(api.post).toHaveBeenCalledWith('/api/email/unsubscribe', { globalUnsubscribe: false }, TOKEN_HEADER);
      expect(screen.getByTestId('unsubscribe-marketing')).toBeTruthy();
    });

    it("keeps the global card and shows the server's reason when re-subscribing fails", async () => {
      api.get.mockReset().mockResolvedValue({
        data: { ...PREFERENCES_WITH_CATEGORY, preferences: { ...PREFERENCES.preferences, globalUnsubscribe: true } },
      });
      api.post.mockRejectedValue(serverRejection(envelope('Emails to this address were stopped'), 409));
      await openLink('/email/unsubscribe#token=good-token');

      fireEvent.click(await screen.findByTestId('global-resubscribe'));

      expect(await screen.findByText('Emails to this address were stopped')).toBeTruthy();
      expect(screen.getByTestId('global-resubscribe')).toBeTruthy();
    });

    it.each([
      ['complaint', 'because a message was reported as spam'],
      ['bounce', 'because a message bounced'],
    ])('shows a suppressed (%s) address as stopped, with no way to re-subscribe', async (reason, cause) => {
      api.get.mockReset().mockResolvedValue({
        data: {
          ...PREFERENCES_WITH_CATEGORY,
          preferences: {
            ...PREFERENCES.preferences,
            globalUnsubscribe: true,
            suppression: { reason, at: '2026-01-02T00:00:00.000Z' },
          },
        },
      });
      await openLink('/email/unsubscribe#token=good-token');

      expect(await screen.findByText('Emails to this address are stopped')).toBeTruthy();
      expect(screen.getByText(new RegExp(cause))).toBeTruthy();
      expect(screen.getByText('To get emails again, contact support. Support: help@example.com')).toBeTruthy();
      expect(screen.queryByTestId('global-resubscribe')).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
    });
  });

  describe('stale link (canResubscribe: false)', () => {
    beforeEach(() => {
      api.post.mockReset();
    });

    it('shows the stale-link block instead of Re-subscribe on the all-unsubscribed card', async () => {
      api.get.mockReset().mockResolvedValue({
        data: {
          ...PREFERENCES_WITH_CATEGORY,
          preferences: { ...PREFERENCES.preferences, globalUnsubscribe: true },
          canResubscribe: false,
        },
      });
      await openLink('/email/unsubscribe#token=good-token');

      expect(await screen.findByTestId('unsubscribe-stale-link-block')).toBeTruthy();
      expect(screen.getByText("This link is from an older email, so it can't turn emails back on.")).toBeTruthy();
      expect(screen.getByText('Or use the unsubscribe link in a newer email from us.')).toBeTruthy();
      expect(screen.queryByTestId('global-resubscribe')).toBeNull();
    });

    it('shows the notice above the category list when some categories are unsubscribed, dropping only their resubscribe button', async () => {
      api.get.mockReset().mockResolvedValue({
        data: {
          email: 'reader@example.com',
          preferences: { unsubscribedCategories: [EmailCategory.MARKETING], globalUnsubscribe: false },
          categories: [EmailCategory.MARKETING, EmailCategory.PRODUCT_UPDATE],
          canResubscribe: false,
        },
      });
      await openLink('/email/unsubscribe#token=good-token');

      const notice = await screen.findByTestId('unsubscribe-stale-link-notice');
      expect(notice.getAttribute('role')).toBe('status');
      expect(
        screen.getByText(
          'This link is from an older email, so it can only unsubscribe. To get emails back, open Settings or use a newer email.'
        )
      ).toBeTruthy();
      expect(screen.getByTestId('unsubscribed-chip-marketing')).toBeTruthy();
      expect(screen.queryByTestId('resubscribe-marketing')).toBeNull();
      expect(screen.queryByTestId('unsubscribe-marketing')).toBeNull();
      expect(screen.getByTestId('unsubscribe-product_update')).toBeTruthy();
    });

    it('shows no notice when nothing is unsubscribed, even on a stale link', async () => {
      api.get.mockReset().mockResolvedValue({ data: { ...PREFERENCES_WITH_CATEGORY, canResubscribe: false } });
      await openLink('/email/unsubscribe#token=good-token');

      await screen.findByText('Marketing');
      expect(screen.queryByTestId('unsubscribe-stale-link-notice')).toBeNull();
    });

    it('brings the Re-subscribe buttons back and removes the notice after unsubscribing through a stale link', async () => {
      api.get.mockReset().mockResolvedValue({
        data: {
          email: 'reader@example.com',
          preferences: { unsubscribedCategories: [EmailCategory.MARKETING], globalUnsubscribe: false },
          categories: [EmailCategory.MARKETING, EmailCategory.PRODUCT_UPDATE],
          canResubscribe: false,
        },
      });
      api.post.mockResolvedValue({
        data: { success: true, message: 'You have been unsubscribed from Product updates.' },
      });
      await openLink('/email/unsubscribe#token=good-token');

      await screen.findByTestId('unsubscribe-stale-link-notice');
      fireEvent.click(screen.getByTestId('unsubscribe-product_update'));

      await waitFor(() => expect(screen.queryByTestId('unsubscribe-stale-link-notice')).toBeNull());
      expect(screen.getByTestId('resubscribe-marketing')).toBeTruthy();
      expect(screen.getByTestId('resubscribe-product_update')).toBeTruthy();
    });

    it('renders Open Settings as a real link to Settings', async () => {
      api.get.mockReset().mockResolvedValue({
        data: {
          ...PREFERENCES_WITH_CATEGORY,
          preferences: { ...PREFERENCES.preferences, globalUnsubscribe: true },
          canResubscribe: false,
        },
      });
      await openLink('/email/unsubscribe#token=good-token');

      const link = await screen.findByTestId('stale-link-settings');
      expect(link.tagName).toBe('A');
      expect(link.getAttribute('href')).toBe('/profile?tab=settings');
    });

    it('lets the suppressed card still win over the stale-link notice', async () => {
      api.get.mockReset().mockResolvedValue({
        data: {
          ...PREFERENCES_WITH_CATEGORY,
          preferences: {
            ...PREFERENCES.preferences,
            globalUnsubscribe: true,
            suppression: { reason: 'bounce', at: '2026-01-02T00:00:00.000Z' },
          },
          canResubscribe: false,
        },
      });
      await openLink('/email/unsubscribe#token=good-token');

      expect(await screen.findByText('Emails to this address are stopped')).toBeTruthy();
      expect(screen.queryByTestId('unsubscribe-stale-link-block')).toBeNull();
      expect(screen.queryByTestId('unsubscribe-stale-link-notice')).toBeNull();
    });
  });
});
