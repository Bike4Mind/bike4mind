import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QaTestWrapper } from '@client/app/components/QaStatus/testTheme';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: (...a: unknown[]) => mockGet(...a) } }));

import { hasQaSearchKeys, parseQaStatusSearch, useQaOverview, useQaRuns, useQaTestHistory } from './qaStatus';

beforeEach(() => mockGet.mockReset().mockResolvedValue({ data: { runs: [], tiles: [], series: [], flaky: [] } }));

describe('qaStatus hooks', () => {
  it('passes testKey through as a query param, not a path segment', async () => {
    const testKey = 'e2e/notebook.spec.ts > Notebook > saves ?#';
    renderHook(() => useQaTestHistory(testKey), { wrapper: QaTestWrapper });
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(mockGet).toHaveBeenCalledWith('/api/admin/qa/tests', { params: { testKey } });
  });

  it('sends normalized filters and waits for a product', async () => {
    const { rerender } = renderHook(
      ({ product }) => useQaOverview({ product, tenant: '', from: '2026-11-01', to: '2026-11-13' }),
      {
        wrapper: QaTestWrapper,
        initialProps: { product: undefined as string | undefined },
      }
    );
    expect(mockGet).not.toHaveBeenCalled();
    rerender({ product: 'product-a' });
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith('/api/admin/qa/overview', {
        params: {
          product: 'product-a',
          branch: 'main',
          // Local midnight of the first day to local midnight after the last.
          from: new Date(2026, 10, 1).toISOString(),
          to: new Date(2026, 10, 14).toISOString(),
        },
      })
    );
  });

  it.each([undefined, 'a'.repeat(24)])('pages runs with a timestamp and optional id cursor (%s)', async beforeId => {
    mockGet.mockResolvedValueOnce({
      data: { runs: [], nextBefore: '2026-09-28T09:00:00.000Z', nextBeforeId: beforeId },
    });
    const { result } = renderHook(() => useQaRuns({ product: 'product-a', from: '2026-09-22', to: '2026-09-28' }), {
      wrapper: QaTestWrapper,
    });
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    await result.current.fetchNextPage();
    expect(mockGet).toHaveBeenLastCalledWith('/api/admin/qa/runs', {
      params: {
        product: 'product-a',
        branch: 'main',
        from: new Date(2026, 8, 22).toISOString(),
        to: new Date(2026, 8, 29).toISOString(),
        before: '2026-09-28T09:00:00.000Z',
        ...(beforeId ? { beforeId } : {}),
      },
    });
  });

  it('refetches the first page when only the viewer timezone changes', async () => {
    const resolveOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
    let timeZone = 'UTC';
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (
      this: Intl.DateTimeFormat
    ) {
      return { ...resolveOptions.call(this), timeZone };
    });
    try {
      const { rerender } = renderHook(() => useQaRuns({ product: 'product-a', from: '2026-01-01', to: '2026-12-31' }), {
        wrapper: QaTestWrapper,
      });
      const filters = {
        product: 'product-a',
        branch: 'main',
        from: new Date(2026, 0, 1).toISOString(),
        to: new Date(2027, 0, 1).toISOString(),
      };
      await waitFor(() =>
        expect(mockGet).toHaveBeenLastCalledWith('/api/admin/qa/runs', { params: { ...filters, tz: 'UTC' } })
      );
      timeZone = 'Europe/London';
      rerender();
      await waitFor(() =>
        expect(mockGet).toHaveBeenLastCalledWith('/api/admin/qa/runs', { params: { ...filters, tz: 'Europe/London' } })
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('parseQaStatusSearch', () => {
  it('keeps known string params and drops the rest', () => {
    expect(
      parseQaStatusSearch({ product: 'product-a', range: '90d', env: 3, branch: 'main', from: '2026-11-01', to: 5 })
    ).toEqual({
      product: 'product-a',
      branch: 'main',
      from: '2026-11-01',
    });
  });
});

describe('hasQaSearchKeys', () => {
  it.each([
    [{}, false],
    [{ unrelated: 'x' }, false],
    [{ product: 'x' }, true],
    [{ tenant: 'x' }, true],
    [{ env: 'x' }, true],
    [{ branch: 'x' }, true],
    [{ from: '2026-11-01' }, true],
    [{ to: '2026-11-02' }, true],
    [{ range: '7d' }, true],
    [{ product: 'x', range: '7d', unrelated: 'y' }, true],
  ])('%j -> %s', (search, expected) => {
    expect(hasQaSearchKeys(search)).toBe(expected);
  });
});
