import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PropsWithChildren } from 'react';
import { AxiosError } from 'axios';
import { useConfig, usePublicConfig, useServerStatus } from './settings';

const state = vi.hoisted(() => ({ authenticated: true, get: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: state.get } }));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useIsFullyAuthenticated: () => state.authenticated,
}));

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

describe('runtime config stays on serverConfig', () => {
  beforeEach(() => {
    state.authenticated = true;
    state.get.mockReset();
  });

  it('resolves transport without requesting the model catalog or client-config', async () => {
    state.get.mockImplementation(async (url: string) => {
      if (url !== '/api/settings/serverConfig') throw new Error('Catalog unavailable');
      return { data: { websocketUrl: 'wss://example.test' } };
    });
    const { wrapper, client } = setup();
    const { result } = renderHook(() => useConfig(), { wrapper });
    await waitFor(() => expect(result.current.data?.websocketUrl).toBe('wss://example.test'));
    expect(state.get).toHaveBeenCalledExactlyOnceWith('/api/settings/serverConfig');
    client.clear();
  });

  it('does not fetch authenticated transport while logged out or mid-MFA', () => {
    state.authenticated = false;
    const { wrapper, client } = setup();
    renderHook(() => useConfig(), { wrapper });
    expect(state.get).not.toHaveBeenCalled();
    client.clear();
  });
});

const publicConfigBody = {
  api_url: 'https://example.test',
  default_theme: 'bike4mind',
  allow_open_registration: false,
  pyodide_base_url: '',
  allow_trusted_devices: true,
  turnstile_site_key: '',
  apple_sign_in_enabled: false,
  support_email: '',
};

const mfaRefusal = () =>
  Object.assign(new AxiosError('forbidden'), {
    response: { status: 403, data: { mfaEnrollmentRequired: true } },
  });

describe('signed-in readers when the bootstrap call is refused', () => {
  beforeEach(() => {
    state.authenticated = true;
    state.get.mockReset();
    state.get.mockImplementation(async (url: string) => {
      if (url === '/api/v1/client-config') throw mfaRefusal();
      if (url === '/api/settings/serverStatus') return { data: { serverStatus: 'maintenance' } };
      if (url === '/api/v1/client-config/public') return { data: publicConfigBody };
      throw new Error(`Unexpected ${url}`);
    });
  });

  it('useServerStatus falls back to the legacy status endpoint', async () => {
    const { wrapper, client } = setup();
    const { result } = renderHook(() => useServerStatus(), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual({ serverStatus: 'maintenance' }));
    client.clear();
  });

  it('usePublicConfig falls back to the pre-login config', async () => {
    const { wrapper, client } = setup();
    const { result } = renderHook(() => usePublicConfig(), { wrapper });
    await waitFor(() => expect(result.current.data?.apiUrl).toBe('https://example.test'));
    expect(result.current.data?.allowTrustedDevices).toBe(true);
    client.clear();
  });
});

describe('signed-in usePublicConfig before the bootstrap resolves', () => {
  it('returns the cached pre-login config while client-config is pending', () => {
    state.authenticated = true;
    state.get.mockReset();
    state.get.mockReturnValue(new Promise(() => {}));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const cached = { apiUrl: 'https://cached.test', allowTrustedDevices: true };
    client.setQueryData(['server-config-public'], cached);
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => usePublicConfig(), { wrapper });
    expect(result.current.data).toEqual(cached);
    expect(state.get).toHaveBeenCalledExactlyOnceWith('/api/v1/client-config');
    client.clear();
  });
});
