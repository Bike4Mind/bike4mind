import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({ get: vi.fn(), enabled: { current: true } }));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get } }));
vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: () => h.enabled.current }));

import { DEFAULT_REALTIME_VOICES, getRealtimeVoices, useOfferedRealtimeVoices } from './realtimeVoices';
import { useRealtimeVoices } from './useRealtimeVoices';

const NOVA = { id: 'nova-id', name: 'Nova', label: 'Nova', description: 'Calm', hue: 300 };

const renderVoices = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useRealtimeVoices(), { wrapper });
};

describe('useRealtimeVoices', () => {
  beforeEach(() => {
    h.get.mockReset();
    h.enabled.current = true;
    useOfferedRealtimeVoices.setState({ voices: DEFAULT_REALTIME_VOICES });
  });

  it('returns the default list until the server answers, then the server list, and shares it with the call store', async () => {
    const list = [DEFAULT_REALTIME_VOICES[0], NOVA];
    h.get.mockResolvedValue({ data: { voices: list } });
    const { result } = renderVoices();

    expect(result.current).toBe(DEFAULT_REALTIME_VOICES);
    await waitFor(() => expect(result.current).toEqual(list));
    expect(h.get).toHaveBeenCalledWith('/api/voice/realtime/voices');
    expect(getRealtimeVoices()).toEqual(list);
  });

  it('asks nothing while realtime calls are off', () => {
    h.enabled.current = false;
    const { result } = renderVoices();

    expect(result.current).toBe(DEFAULT_REALTIME_VOICES);
    expect(h.get).not.toHaveBeenCalled();
  });

  it('keeps the default list when the request fails or the answer is empty', async () => {
    h.get.mockRejectedValue(new Error('offline'));
    const failed = renderVoices();
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(failed.result.current).toBe(DEFAULT_REALTIME_VOICES);

    h.get.mockReset();
    h.get.mockResolvedValue({ data: { voices: [] } });
    const empty = renderVoices();
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(empty.result.current).toBe(DEFAULT_REALTIME_VOICES);
    expect(getRealtimeVoices()).toBe(DEFAULT_REALTIME_VOICES);
  });
});
