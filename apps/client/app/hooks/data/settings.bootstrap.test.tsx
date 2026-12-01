import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PropsWithChildren } from 'react';
import { useConfig } from './settings';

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
