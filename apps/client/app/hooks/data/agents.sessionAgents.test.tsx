import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({ get: vi.fn(), info: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get } }));
vi.mock('sonner', () => ({ toast: { info: h.info, error: vi.fn() } }));
vi.mock('@client/app/hooks/useSessionLayout', () => ({
  default: (selector: (s: { pendingOptimisticId: null }) => unknown) => selector({ pendingOptimisticId: null }),
}));

import { useGetSessionAgents } from './agents';

const alpha = { id: 'a1', name: 'Alpha' };
const beta = { id: 'a2', name: 'Beta' };
const reply = (agents: unknown[], unavailableAgentIds: string[] = []) => ({
  data: { agents, unavailableAgentIds },
});

function setup(sessionId = 'session-1') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useGetSessionAgents(sessionId), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

beforeEach(() => {
  h.get.mockReset();
  h.info.mockReset();
});

describe('useGetSessionAgents - another reply mounts after a failed read', () => {
  it.each([
    [404, 1],
    [500, 2],
  ])('after a %i makes %i request(s) in all', async (status, requests) => {
    h.get.mockRejectedValue({ isAxiosError: true, response: { status } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const first = renderHook(() => useGetSessionAgents('session-1'), { wrapper });
    await waitFor(() => expect(first.result.current.isError).toBe(true));

    const second = renderHook(() => useGetSessionAgents('session-1'), { wrapper });
    await waitFor(() => expect(second.result.current.isError).toBe(true));

    expect(h.get).toHaveBeenCalledTimes(requests);
  });
});

describe('useGetSessionAgents - an attached agent stops being available', () => {
  it('says so once, and names the default assistant when none is left', async () => {
    h.get.mockResolvedValueOnce(reply([alpha])).mockResolvedValue(reply([], ['a1']));
    const { result } = setup();
    await waitFor(() => expect(result.current.data).toHaveLength(1));

    await act(() => result.current.refetch());
    await act(() => result.current.refetch());

    expect(h.info).toHaveBeenCalledTimes(1);
    expect(h.info.mock.calls[0][0]).toBe('Alpha is no longer available to you. Replies now use the default assistant.');
  });

  it('does not mention the default assistant while another agent remains', async () => {
    h.get.mockResolvedValueOnce(reply([alpha, beta])).mockResolvedValue(reply([beta], ['a1']));
    const { result } = setup();
    await waitFor(() => expect(result.current.data).toHaveLength(2));

    await act(() => result.current.refetch());

    expect(h.info.mock.calls[0][0]).toBe('Alpha is no longer available to you.');
  });

  it('stays quiet on a first load with nothing lost, on a detach and on a failed request', async () => {
    h.get
      .mockResolvedValueOnce(reply([alpha]))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(reply([]));
    const { result } = setup();
    await waitFor(() => expect(result.current.data).toHaveLength(1));

    await act(() => result.current.refetch());
    await act(() => result.current.refetch());

    expect(h.info).not.toHaveBeenCalled();
  });

  it('gives one unnamed notice for agents lost before the page loaded', async () => {
    h.get.mockResolvedValue(reply([], ['a8', 'a9']));
    const { result } = setup('fresh-all-lost');
    await waitFor(() => expect(result.current.data).toHaveLength(0));

    expect(h.info.mock.calls.map(call => call[0])).toEqual([
      'An agent in this notebook is no longer available to you. Replies now use the default assistant.',
    ]);
  });

  it('leaves the default assistant out of the unnamed notice while another agent remains', async () => {
    h.get.mockResolvedValue(reply([beta], ['a9']));
    const { result } = setup('fresh-one-left');
    await waitFor(() => expect(result.current.data).toHaveLength(1));

    expect(h.info.mock.calls.map(call => call[0])).toEqual([
      'An agent in this notebook is no longer available to you.',
    ]);
  });

  it('does not repeat the unnamed notice on a refetch or a remount with an empty cache', async () => {
    h.get.mockResolvedValue(reply([beta], ['a9']));
    const first = setup('fresh-repeat');
    await waitFor(() => expect(first.result.current.data).toHaveLength(1));
    await act(() => first.result.current.refetch());
    first.unmount();
    const second = setup('fresh-repeat');
    await waitFor(() => expect(second.result.current.data).toHaveLength(1));

    expect(h.info).toHaveBeenCalledTimes(1);
  });

  it('does not add an unnamed notice after the named one', async () => {
    h.get.mockResolvedValueOnce(reply([alpha, beta])).mockResolvedValue(reply([beta], ['a1']));
    const first = setup('named-first');
    await waitFor(() => expect(first.result.current.data).toHaveLength(2));
    await act(() => first.result.current.refetch());
    await act(() => first.result.current.refetch());
    first.unmount();
    const second = setup('named-first');
    await waitFor(() => expect(second.result.current.data).toHaveLength(1));

    expect(h.info.mock.calls.map(call => call[0])).toEqual(['Alpha is no longer available to you.']);
  });
});
