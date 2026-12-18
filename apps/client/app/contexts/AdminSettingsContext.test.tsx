import React from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiGet, state } = vi.hoisted(() => ({ apiGet: vi.fn(), state: { token: true } }));

vi.mock('./ApiContext', () => ({ api: { get: apiGet } }));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (s: { accessToken: string | null }) => unknown) =>
    select({ accessToken: state.token ? 'token' : null }),
}));

import { useAdminSettingFlag } from './AdminSettingsContext';

const wrapper = ({ children }: { children: React.ReactNode }) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

const stored = (settingValue: string | boolean | number) => ({
  data: [{ settingName: 'statusPagePublicEnabled', settingValue }],
});

describe('useAdminSettingFlag', () => {
  beforeEach(() => {
    apiGet.mockReset();
    state.token = true;
  });

  it.each([['true'], [true], ['1']])('returns true when the stored value is %s', async value => {
    apiGet.mockResolvedValue(stored(value));
    const { result } = renderHook(() => useAdminSettingFlag('statusPagePublicEnabled'), { wrapper });
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('returns false for a stored false value', async () => {
    apiGet.mockResolvedValue(stored('false'));
    const { result } = renderHook(() => useAdminSettingFlag('statusPagePublicEnabled'), { wrapper });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(1));
    expect(result.current).toBe(false);
  });

  it('returns false and does not fetch without an access token', () => {
    state.token = false;
    const { result } = renderHook(() => useAdminSettingFlag('statusPagePublicEnabled'), { wrapper });
    expect(result.current).toBe(false);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('returns false when the fetch fails', async () => {
    apiGet.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useAdminSettingFlag('statusPagePublicEnabled'), { wrapper });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(1));
    expect(result.current).toBe(false);
  });
});
