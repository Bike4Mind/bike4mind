// @vitest-environment jsdom
import React from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const api = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api }));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const URL_LAKE = '/email/lake-digest/unsubscribe#token=abc.def';
const prefs = (over: Record<string, unknown> = {}) => ({
  linkScope: 'lake',
  linkLakeId: 'B',
  globallyUnsubscribed: false,
  subscriptions: [
    { dataLakeId: 'A', name: 'Alpha' },
    { dataLakeId: 'B', name: 'Beta' },
    { dataLakeId: 'C', name: null },
  ],
  ...over,
});

const mockApi = (preferences: unknown) =>
  api.post.mockImplementation(async (url: string) => {
    if (url === '/api/email/lake-digest/preferences') return { data: preferences };
    return { data: { success: true } };
  });

async function openLink(url: string) {
  window.history.replaceState(null, '', url);
  const { captureEmailLinkToken } = await import('@client/app/utils/emailLinkToken');
  captureEmailLinkToken();
  const { default: Page } = await import('./lakeDigestUnsubscribe');
  render(<Page />, { wrapper: TestWrapper });
}

const expectLinks = () => {
  expect(screen.getByTestId('lake-digest-unsub-settings-link').getAttribute('href')).toBe('/profile?tab=settings');
  expect(screen.getByTestId('lake-digest-unsub-open-link')).toBeTruthy();
};

beforeEach(() => api.post.mockReset());
afterEach(() => {
  vi.resetModules();
  window.history.replaceState(null, '', '/');
});

describe('LakeDigestUnsubscribePage', () => {
  it('lists on open without changing anything, link lake first', async () => {
    mockApi(prefs());
    await openLink(URL_LAKE);
    await screen.findByTestId('lake-digest-unsub-list');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/api/email/lake-digest/preferences', { token: 'abc.def' });
    expect(screen.getByTestId('lake-digest-unsub-title').textContent).toBe('Lake digest emails');
    expect(screen.getByTestId('lake-digest-unsub-link-lake-btn').textContent).toBe('Stop emails for Beta');
    const rows = screen.getByTestId('lake-digest-unsub-list').children;
    expect(rows[0].getAttribute('data-testid')).toBe('lake-digest-unsub-row-A');
    expect(screen.queryByTestId('lake-digest-unsub-row-B')).toBeNull();
    expect(screen.getByText('A lake that is archived or no longer available to you')).toBeTruthy();
    expectLinks();
  });

  it('the main button stops the link lake and the row shows Stopped with the settings note', async () => {
    mockApi(prefs());
    await openLink(URL_LAKE);
    expect(screen.queryByTestId('lake-digest-unsub-row-B')).toBeNull();
    fireEvent.click(await screen.findByTestId('lake-digest-unsub-link-lake-btn'));
    await screen.findByTestId('lake-digest-unsub-stopped-B');
    expect(api.post).toHaveBeenCalledWith('/api/email/lake-digest/unsubscribe', { token: 'abc.def', lakeId: 'B' });
    expect(screen.getByTestId('lake-digest-unsub-reenable-B-link').getAttribute('href')).toBe('/lakes/B?digest=on');
    expect(screen.getByTestId('lake-digest-unsub-undo-note').textContent).toContain('asks before switching');
    expect(screen.getByTestId('lake-digest-unsub-list').children[0].getAttribute('data-testid')).toBe(
      'lake-digest-unsub-row-B'
    );
  });

  it('a long lake name still renders its row with Stopped and the Turn back on link', async () => {
    const longName = 'Quarterly harbour tide and shipping notes '.repeat(6).trim();
    mockApi(prefs({ subscriptions: [{ dataLakeId: 'L', name: longName }], linkLakeId: 'L' }));
    await openLink(URL_LAKE);
    fireEvent.click(await screen.findByTestId('lake-digest-unsub-link-lake-btn'));
    await screen.findByTestId('lake-digest-unsub-stopped-L');
    expect(screen.getByTestId('lake-digest-unsub-row-L').textContent).toContain(longName);
    expect(screen.getByTestId('lake-digest-unsub-reenable-L-link').getAttribute('href')).toBe('/lakes/L?digest=on');
  });

  it('a second lake can be stopped from the same page', async () => {
    mockApi(prefs());
    await openLink(URL_LAKE);
    fireEvent.click(await screen.findByTestId('lake-digest-unsub-stop-A-btn'));
    await screen.findByTestId('lake-digest-unsub-stopped-A');
    expect(api.post).toHaveBeenLastCalledWith('/api/email/lake-digest/unsubscribe', { token: 'abc.def', lakeId: 'A' });
    expect(screen.getByTestId('lake-digest-unsub-stop-C-btn')).toBeTruthy();
  });

  it('an all link has Stop all lake digests as the main button, and it stops every row', async () => {
    mockApi(prefs({ linkScope: 'all', linkLakeId: null }));
    await openLink(URL_LAKE);
    expect(screen.queryByTestId('lake-digest-unsub-link-lake-btn')).toBeNull();
    fireEvent.click(await screen.findByTestId('lake-digest-unsub-all-btn'));
    await screen.findByTestId('lake-digest-unsub-stopped-C');
    expect(api.post).toHaveBeenLastCalledWith('/api/email/lake-digest/unsubscribe', { token: 'abc.def', all: true });
    expect(screen.getByTestId('lake-digest-unsub-stopped-A')).toBeTruthy();
    expect(screen.getByTestId('lake-digest-unsub-undo-note')).toBeTruthy();
    expect(screen.getByTestId('lake-digest-unsub-reenable-A-link').getAttribute('href')).toBe('/lakes/A?digest=on');
    expect(screen.queryByTestId('lake-digest-unsub-reenable-C-link')).toBeNull();
  });

  it('notes a globally unsubscribed address', async () => {
    mockApi(prefs({ globallyUnsubscribed: true }));
    await openLink(URL_LAKE);
    await screen.findByTestId('lake-digest-unsub-global-note');
    expectLinks();
  });

  it('says so when there are no subscriptions', async () => {
    mockApi(prefs({ linkScope: 'all', linkLakeId: null, subscriptions: [] }));
    await openLink(URL_LAKE);
    expect((await screen.findByTestId('lake-digest-unsub-empty')).textContent).toBe(
      'You are not subscribed to any lake digests.'
    );
    expectLinks();
  });

  it('says the link lake is already off when it is not in the list, with or without other subscriptions', async () => {
    mockApi(prefs({ linkLakeId: 'Z' }));
    await openLink(URL_LAKE);
    expect((await screen.findByTestId('lake-digest-link-lake-off')).textContent).toBe(
      'The digest for that lake is already off.'
    );
    expect(screen.getByTestId('lake-digest-unsub-list')).toBeTruthy();
    expect(screen.queryByTestId('lake-digest-unsub-link-lake-btn')).toBeNull();
  });

  it('says it once when the link lake is off and nothing else remains', async () => {
    mockApi(prefs({ linkLakeId: 'Z', subscriptions: [] }));
    await openLink(URL_LAKE);
    await screen.findByTestId('lake-digest-link-lake-off');
    expect(screen.queryByTestId('lake-digest-unsub-empty')).toBeNull();
  });

  it('asks to open the email link again when the token is gone, without calling the API', async () => {
    await openLink('/email/lake-digest/unsubscribe');
    expect(screen.getByTestId('lake-digest-unsub-message').textContent).toBe('Open the link from your email again.');
    expect(api.post).not.toHaveBeenCalled();
    expectLinks();
  });

  it('says the link is not valid for a tampered token', async () => {
    api.post.mockRejectedValueOnce({ response: { status: 400 } });
    await openLink(URL_LAKE);
    await waitFor(() =>
      expect(screen.getByTestId('lake-digest-unsub-message').textContent).toBe('This link is not valid.')
    );
    expectLinks();
  });

  it('shows an error and keeps the row when a stop fails', async () => {
    mockApi(prefs());
    await openLink(URL_LAKE);
    const stopBtn = await screen.findByTestId('lake-digest-unsub-stop-A-btn');
    api.post.mockRejectedValueOnce(new Error('500'));
    fireEvent.click(stopBtn);
    await screen.findByTestId('lake-digest-unsub-error');
    expect(screen.queryByTestId('lake-digest-unsub-stopped-A')).toBeNull();
  });
});
