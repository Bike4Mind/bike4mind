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

async function openLink(url: string) {
  window.history.replaceState(null, '', url);
  const { captureEmailLinkToken } = await import('@client/app/utils/emailLinkToken');
  captureEmailLinkToken();
  const { default: Page } = await import('./lakeDigestUnsubscribe');
  render(<Page />, { wrapper: TestWrapper });
}

beforeEach(() => api.post.mockReset().mockResolvedValue({ data: { success: true } }));
afterEach(() => {
  vi.resetModules();
  window.history.replaceState(null, '', '/');
});

describe('LakeDigestUnsubscribePage', () => {
  it('sends nothing until the button is clicked, then posts the token', async () => {
    await openLink('/email/lake-digest/unsubscribe#token=abc.def');
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('lake-digest-unsub-confirm-btn'));
    await waitFor(() => expect(screen.getByTestId('lake-digest-unsub-message').textContent).toMatch(/Done/));
    expect(api.post).toHaveBeenCalledWith('/api/email/lake-digest/unsubscribe', { token: 'abc.def' });
  });

  it('says so when the request fails', async () => {
    api.post.mockRejectedValueOnce(new Error('400'));
    await openLink('/email/lake-digest/unsubscribe#token=abc.def');
    fireEvent.click(screen.getByTestId('lake-digest-unsub-confirm-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('lake-digest-unsub-message').textContent).toMatch(/could not be used/)
    );
  });

  it('offers no button without a token', async () => {
    await openLink('/email/lake-digest/unsubscribe');
    expect(screen.queryByTestId('lake-digest-unsub-confirm-btn')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });
});
