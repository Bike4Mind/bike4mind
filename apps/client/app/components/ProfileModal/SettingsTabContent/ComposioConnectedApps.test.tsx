import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  confirm: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) =>
      ({ 'settings.connected_apps.link': 'Link', 'settings.connected_apps.unlink': 'Unlink' })[key] ?? fallback ?? key,
  }),
}));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post, delete: h.del } }));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => h.confirm }));

import ComposioConnectedApps from './ComposioConnectedApps';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderApps = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <ComposioConnectedApps />
      </CssVarsProvider>
    </QueryClientProvider>
  );
};

const statusResponse = (
  connections: Array<{ integration: string; connectedAccountId: string; status: string }>,
  enabledApps: string[] = ['gmail']
) => h.get.mockResolvedValue({ status: 200, data: { connections, enabledApps } });

describe('ComposioConnectedApps', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, href: 'http://localhost/profile', search: '', pathname: '/profile', hash: '' },
    });
  });
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it('renders nothing when the status route answers 404', async () => {
    h.get.mockResolvedValue({ status: 404, data: { error: 'Not found' } });
    const { container } = renderApps();
    await waitFor(() => expect(h.get).toHaveBeenCalledTimes(1));
    expect(container.querySelector('[data-testid^="composio-app-"]')).toBeNull();
    expect(container.textContent).toBe('');
    expect(h.toastError).not.toHaveBeenCalled();
    expect(h.get).toHaveBeenCalledTimes(1);
  });

  it('shows Link for an unconnected app and sends the browser to the connect link', async () => {
    statusResponse([]);
    h.post.mockResolvedValue({ data: { redirectUrl: 'https://connect.example/link' } });
    renderApps();
    const button = await screen.findByTestId('composio-app-action-btn-gmail');
    expect(button).toHaveTextContent('Link');
    await userEvent.click(button);
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/api/integrations/composio/connect', { integration: 'gmail' })
    );
    await waitFor(() => expect(window.location.href).toBe('https://connect.example/link'));
  });

  it('confirms before unlinking a connected app, then deletes and refetches', async () => {
    statusResponse([{ integration: 'gmail', connectedAccountId: 'ca_1', status: 'ACTIVE' }]);
    h.del.mockResolvedValue({ data: { success: true } });
    renderApps();
    const button = await screen.findByTestId('composio-app-action-btn-gmail');
    expect(button).toHaveTextContent('Unlink');
    await userEvent.click(button);
    expect(h.del).not.toHaveBeenCalled();
    const opts = h.confirm.mock.calls[0][0] as { onOk: () => void };

    statusResponse([]);
    opts.onOk();
    await waitFor(() =>
      expect(h.del).toHaveBeenCalledWith('/api/integrations/composio/disconnect', {
        data: { connectedAccountId: 'ca_1' },
      })
    );
    await waitFor(() => expect(h.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('composio-app-action-btn-gmail')).toHaveTextContent('Link'));
  });

  it.each(['EXPIRED', 'FAILED'])('shows Reconnect for a %s connection', async status => {
    statusResponse([{ integration: 'gmail', connectedAccountId: 'ca_1', status }]);
    h.post.mockResolvedValue({ data: { redirectUrl: 'https://connect.example/again' } });
    renderApps();
    const button = await screen.findByTestId('composio-app-action-btn-gmail');
    expect(button).toHaveTextContent('Reconnect');
    expect(screen.getByTestId('composio-app-unlink-expired-btn-gmail')).toBeInTheDocument();
    await userEvent.click(button);
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
  });

  it('reads a pending account as not connected', async () => {
    statusResponse([{ integration: 'gmail', connectedAccountId: 'ca_1', status: 'INITIATED' }]);
    renderApps();
    expect(await screen.findByTestId('composio-app-action-btn-gmail')).toHaveTextContent('Link');
  });

  it('renders nothing when no app is enabled and none is connected', async () => {
    statusResponse([], []);
    const { container } = renderApps();
    await waitFor(() => expect(h.get).toHaveBeenCalledTimes(1));
    expect(container.querySelector('[data-testid^="composio-app-"]')).toBeNull();
  });

  it('renders a row only for the enabled app', async () => {
    statusResponse([], ['asana']);
    renderApps();
    expect(await screen.findByTestId('composio-app-asana')).toBeInTheDocument();
    expect(screen.queryByTestId('composio-app-gmail')).toBeNull();
    expect(screen.queryByTestId('composio-app-hubspot')).toBeNull();
  });

  it.each(['ACTIVE', 'EXPIRED'])('shows only Unlink for a %s connection of a disabled app', async status => {
    statusResponse([{ integration: 'gmail', connectedAccountId: 'ca_1', status }], []);
    renderApps();
    const button = await screen.findByTestId('composio-app-action-btn-gmail');
    expect(button).toHaveTextContent('Unlink');
    expect(screen.queryByTestId('composio-app-unlink-expired-btn-gmail')).toBeNull();
    await userEvent.click(button);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.post).not.toHaveBeenCalled();
  });
});
