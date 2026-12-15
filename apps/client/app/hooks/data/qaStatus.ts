/**
 * Data hooks for the admin QA status page (`/admin/qa`). Read models are
 * type-only imports from server/qa/reads.ts, as in hooks/data/deepAgents.ts.
 */
import { statusPathTarget } from '@bike4mind/common/status';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type {
  QaDayTotal,
  QaDiffTest,
  QaE2eStats,
  QaFacets,
  QaFlakyRow,
  QaLatencyStats,
  QaMediaView,
  QaOverview,
  QaProductSummary,
  QaRunDetail,
  QaRunDiff,
  QaRunPage,
  QaRunSummary,
  QaSeriesPoint,
  QaSummary,
  QaTestHistory,
  QaTestView,
  QaTile,
} from '@server/qa/reads';
import { api } from '@client/app/contexts/ApiContext';
import { rangeInstants, resolveRange } from '@client/app/components/QaStatus/dateRange';

export type {
  QaDayTotal,
  QaDiffTest,
  QaE2eStats,
  QaFacets,
  QaFlakyRow,
  QaLatencyStats,
  QaMediaView,
  QaOverview,
  QaProductSummary,
  QaRunDetail,
  QaRunDiff,
  QaRunPage,
  QaRunSummary,
  QaSeriesPoint,
  QaSummary,
  QaTestHistory,
  QaTestView,
  QaTile,
};

/** `/admin/qa` search params. Server-side twin: parseQaFilters in server/qa/filters.ts. */
export interface QaStatusSearch {
  product?: string;
  tenant?: string;
  env?: string;
  branch?: string;
  /** Exact run trigger, e.g. "Run via Schedule". */
  trigger?: string;
  /** Inclusive local days, YYYY-MM-DD; see components/QaStatus/dateRange.ts. */
  from?: string;
  to?: string;
  /** Older links only; from/to win when present. */
  range?: '7d' | '30d';
}

/** True when the search carries any QA filter key, whatever its value. */
export function hasQaSearchKeys(search: Record<string, unknown>): boolean {
  return statusPathTarget('/status', Object.keys(search)).kind === 'qa';
}

export function parseQaStatusSearch(search: Record<string, unknown>): QaStatusSearch {
  const out: QaStatusSearch = {};
  for (const key of ['product', 'tenant', 'env', 'branch', 'trigger', 'from', 'to'] as const) {
    const value = search[key];
    if (typeof value === 'string' && value) out[key] = value;
  }
  if (search.range === '7d' || search.range === '30d') out.range = search.range;
  return out;
}

function filterParams(search: QaStatusSearch): Record<string, string> {
  const params: Record<string, string> = {
    product: search.product ?? '',
    branch: search.branch || 'main',
    ...rangeInstants(resolveRange(search)),
  };
  if (search.tenant) params.tenant = search.tenant;
  if (search.env) params.env = search.env;
  if (search.trigger) params.trigger = search.trigger;
  return params;
}

export function useQaFacets(product?: string) {
  return useQuery({
    queryKey: ['qa-facets', product ?? null],
    queryFn: async () => (await api.get<QaFacets>('/api/admin/qa/facets', { params: product ? { product } : {} })).data,
  });
}

export function useQaOverview(search: QaStatusSearch) {
  const params = filterParams(search);
  return useQuery({
    queryKey: ['qa-overview', params],
    enabled: Boolean(search.product),
    refetchInterval: 60_000,
    queryFn: async () => (await api.get<QaOverview>('/api/admin/qa/overview', { params })).data,
  });
}

/** Every product, so product and tenant are left out of the key and the request. */
export function useQaSummary(search: QaStatusSearch) {
  const { branch, from, to, env } = filterParams(search);
  const params = { branch, from, to, ...(env ? { env } : {}) };
  return useQuery({
    queryKey: ['qa-summary', params],
    refetchInterval: 60_000,
    queryFn: async () => (await api.get<QaSummary>('/api/admin/qa/summary', { params })).data,
  });
}

export function useQaRuns(search: QaStatusSearch) {
  const params = filterParams(search);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return useInfiniteQuery({
    queryKey: ['qa-runs', params, timeZone],
    enabled: Boolean(search.product),
    initialPageParam: undefined as { before: string; beforeId?: string } | undefined,
    queryFn: async ({ pageParam }) =>
      (
        await api.get<QaRunPage>('/api/admin/qa/runs', {
          params: { ...params, ...(pageParam ?? { tz: timeZone }) },
        })
      ).data,
    getNextPageParam: last =>
      last.nextBefore
        ? { before: last.nextBefore, ...(last.nextBeforeId ? { beforeId: last.nextBeforeId } : {}) }
        : undefined,
  });
}

export function useQaRunDetail(id: string | null) {
  return useQuery({
    queryKey: ['qa-run', id],
    enabled: Boolean(id),
    // Signed media URLs and the report token last an hour; refresh well before that.
    staleTime: 10 * 60_000,
    queryFn: async () => (await api.get<QaRunDetail>(`/api/admin/qa/runs/${id}`)).data,
  });
}

/** The key rides as ?testKey= because it contains / > ? and #. */
export function useQaTestHistory(testKey: string | null) {
  return useQuery({
    queryKey: ['qa-test', testKey],
    enabled: Boolean(testKey),
    queryFn: async () => (await api.get<QaTestHistory>('/api/admin/qa/tests', { params: { testKey } })).data,
  });
}
