/** Admin QA status (`/admin/qa`): ops summary, tiles, trend charts, flaky tests and run history. Reads: pages/api/admin/qa. */
import { FC } from 'react';
import { Alert, Box, Stack, Typography } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { qaStatusRoute } from '@client/app/router';
import {
  useQaFacets,
  useQaOverview,
  useQaRuns,
  useQaSummary,
  type QaStatusSearch,
} from '@client/app/hooks/data/qaStatus';
import StatusFilters from '@client/app/components/QaStatus/StatusFilters';
import StatusSummary from '@client/app/components/QaStatus/StatusSummary';
import StatusTiles from '@client/app/components/QaStatus/StatusTiles';
import StatusCharts from '@client/app/components/QaStatus/StatusCharts';
import FlakyTable from '@client/app/components/QaStatus/FlakyTable';
import RunList from '@client/app/components/QaStatus/RunList';
import StatusHeader from '@client/app/components/QaStatus/StatusHeader';
import RunExpanded from '@client/app/components/QaStatus/RunExpanded';
import { chartRangeFor, resolveRange } from '@client/app/components/QaStatus/dateRange';

/** Shown first when the URL names no product; any other product is one dropdown pick away. */
const DEFAULT_PRODUCT = 'bike4mind';

const QaStatusPage: FC = () => {
  useDocumentTitle('QA Status');
  const search = qaStatusRoute.useSearch();
  const navigate = useNavigate();
  // Unscoped facets pick the default product; scoped ones fill the tenant/env options.
  const allFacets = useQaFacets();
  const products = allFacets.data?.products;
  const product = search.product ?? (products?.includes(DEFAULT_PRODUCT) ? DEFAULT_PRODUCT : products?.[0]);
  const facets = useQaFacets(product);
  const effective: QaStatusSearch = { ...search, product };
  const overview = useQaOverview(effective);
  const runs = useQaRuns(effective);
  const summary = useQaSummary(effective);

  const onChange = (patch: Partial<QaStatusSearch>) =>
    navigate({ from: '/admin/qa', to: '/admin/qa', search: prev => ({ ...prev, ...patch }) });
  // Detail pages keep the filters so their Back to status link can restore them.
  const openRun = (id: string) => navigate({ to: '/admin/qa/runs/$id', params: { id }, search });
  const openTest = (testKey: string) => navigate({ to: '/admin/qa/tests/$testKey', params: { testKey }, search });

  return (
    <Box>
      <Stack spacing={3}>
        <StatusHeader>
          <Typography level="h3">QA status</Typography>
        </StatusHeader>
        <StatusFilters search={effective} facets={facets.data} onChange={onChange} />
        {allFacets.data && allFacets.data.products.length === 0 && <Alert>No QA runs ingested yet.</Alert>}
        {(overview.isError || runs.isError || summary.isError) && (
          <Alert color="danger">Could not load QA status.</Alert>
        )}
        {/* Waits for the product list so the swatch colors do not change once it arrives. */}
        {summary.data && !allFacets.isLoading && (
          <StatusSummary
            summary={summary.data}
            range={resolveRange(effective)}
            branch={effective.branch || 'main'}
            env={effective.env}
            colorOrder={products}
          />
        )}
        {overview.data && (
          <>
            <StatusTiles tiles={overview.data.tiles} onOpenRun={openRun} />
            <StatusCharts
              series={overview.data.series}
              range={chartRangeFor(resolveRange(effective))}
              metricKinds={facets.data?.metricKinds}
            />
            <FlakyTable rows={overview.data.flaky} onOpenTest={openTest} />
          </>
        )}
        {product && (
          <RunList
            runs={runs.data?.pages.flatMap(p => p.runs) ?? []}
            onOpenRun={openRun}
            renderExpanded={run => <RunExpanded runId={run.id} onOpenTest={openTest} />}
            hasMore={Boolean(runs.hasNextPage)}
            onLoadMore={() => runs.fetchNextPage()}
            dayTotals={runs.data?.pages[0]?.dayTotals}
          />
        )}
      </Stack>
    </Box>
  );
};

export default QaStatusPage;
