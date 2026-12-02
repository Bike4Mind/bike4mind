import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { useIssueFilingStatus, useUpdateSecurityScanSchedule } from './admin';

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: mocks.post, get: mocks.get } }));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('useUpdateSecurityScanSchedule', () => {
  it('refreshes the per-scan schedule, the all-scans schedules the summary table reads, and the overview', async () => {
    mocks.post.mockResolvedValue({ data: {} });
    const cache = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const invalidate = vi.spyOn(cache, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={cache}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useUpdateSecurityScanSchedule('web'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({ enabled: true });
    });

    expect(mocks.post).toHaveBeenCalledWith('/api/admin/security-scan-schedule/web', { enabled: true });
    const keys = invalidate.mock.calls.map(([filters]) => filters?.queryKey);
    expect(keys).toContainEqual(['admin', 'security-scan-schedule', 'web']);
    expect(keys).toContainEqual(['admin', 'security-scan-schedules']);
    expect(keys).toContainEqual(['admin', 'security-dashboard', 'overview']);
  });
});

describe('useIssueFilingStatus', () => {
  const STATUS_PATH = '/api/premium-sentinel/secops-triage/status';
  const renderStatus = (enabled: boolean) => {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={cache}>{children}</QueryClientProvider>
    );
    return renderHook(() => useIssueFilingStatus(enabled), { wrapper });
  };
  const httpError = (status: number) =>
    new AxiosError('failed', String(status), undefined, undefined, {
      status,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: {},
    });

  it('makes no request while disabled', () => {
    const { result } = renderStatus(false);
    expect(result.current.fetchStatus).toBe('idle');
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('reads the status when enabled', async () => {
    mocks.get.mockResolvedValue({ data: { enabled: true } });
    const { result } = renderStatus(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mocks.get).toHaveBeenCalledWith(STATUS_PATH);
    expect(result.current.data).toEqual({ enabled: true });
  });

  it('answers null, not an error, when the endpoint is not deployed', async () => {
    mocks.get.mockRejectedValue(httpError(404));
    const { result } = renderStatus(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it('reports any other failure as an error', async () => {
    mocks.get.mockRejectedValue(httpError(500));
    const { result } = renderStatus(true);
    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});
