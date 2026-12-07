// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const data = vi.hoisted(() => ({
  createFetchDataSource: vi.fn((options: unknown) => ({ options })),
  summary: null as unknown,
}));

vi.mock('@bike4mind/status-ui/data', () => ({
  createFetchDataSource: data.createFetchDataSource,
  sharedStatusStore: () => ({
    store: {
      subscribe: () => () => {},
      getState: () => ({ summary: data.summary }),
    },
  }),
}));

const load = async (site?: string) => {
  vi.resetModules();
  if (site) vi.stubEnv('NEXT_PUBLIC_STATUS_PAGE_URL', site);
  else vi.stubEnv('NEXT_PUBLIC_STATUS_PAGE_URL', '');
  return import('./statusData');
};

describe('statusData', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    data.createFetchDataSource.mockClear();
    data.summary = null;
  });

  it('reads the status site data files when a status site is configured', async () => {
    const { statusDataSource } = await load('https://status.example.com');
    statusDataSource();
    expect(data.createFetchDataSource).toHaveBeenCalledWith({
      baseUrl: 'https://status.example.com/data/v1',
      hosted: true,
    });
  });

  it('reads the app status API when no status site is configured', async () => {
    const { statusDataSource } = await load();
    statusDataSource();
    expect(data.createFetchDataSource).toHaveBeenCalledWith({
      baseUrl: '/api/status',
      flatNames: true,
      hosted: false,
    });
  });

  it('creates the data source once', async () => {
    const { statusDataSource } = await load();
    expect(statusDataSource()).toBe(statusDataSource());
    expect(data.createFetchDataSource).toHaveBeenCalledTimes(1);
  });

  describe('useStatusPageHref', () => {
    it('is null with no status site and no served summary', async () => {
      const { useStatusPageHref } = await load();
      const { result } = renderHook(() => useStatusPageHref());
      expect(result.current).toBeNull();
    });

    it('points at the in-app status page once a summary is served', async () => {
      data.summary = { mode: 'fresh' };
      const { useStatusPageHref } = await load();
      const { result } = renderHook(() => useStatusPageHref());
      act(() => {});
      expect(result.current).toBe(`${window.location.origin}/status`);
    });

    it('points at the status site when one is configured', async () => {
      const { useStatusPageHref } = await load('https://status.example.com');
      const { result } = renderHook(() => useStatusPageHref());
      expect(result.current).toBe('https://status.example.com');
    });
  });
});
