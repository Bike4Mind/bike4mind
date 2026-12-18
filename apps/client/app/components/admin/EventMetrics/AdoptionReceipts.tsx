import { Button, Stack, Typography } from '@mui/joy';
import { useInfiniteQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import {
  adoptionQueryParams,
  adoptionReceiptsResponseSchema,
  type AdoptionReceipt,
  type FeatureAdoptionQuery,
} from '@client/app/utils/featureAdoption';
import { DataTable, DATETIME_COLUMN_WIDTH, ErrorState, LoadingState } from '../shared';

const OUTCOME_LABELS: Record<NonNullable<AdoptionReceipt['outcome']>, string> = {
  succeeded: 'Succeeded',
  failed: 'Failed',
  stopped: 'Stopped by user',
};

/** One user's recorded operations for a feature; agrees with the attempt counts because both read the same rows. */
export function AdoptionReceipts({
  query,
  feature,
  userId,
  onClose,
}: {
  query: FeatureAdoptionQuery;
  feature: string;
  userId: string;
  onClose: () => void;
}) {
  const params = `${adoptionQueryParams(query)}&${new URLSearchParams({ feature, userId }).toString()}`;
  const receipts = useInfiniteQuery({
    queryKey: ['feature-adoption-receipts', params],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      adoptionReceiptsResponseSchema.parse(
        (
          await api.get(
            `/api/admin/analytics/feature-adoption/operations?${params}${pageParam ? `&cursor=${pageParam}` : ''}`
          )
        ).data
      ),
    getNextPageParam: page => page.nextCursor ?? undefined,
    staleTime: 60_000,
  });
  const rows = receipts.data?.pages.flatMap(page => page.receipts) ?? [];
  return (
    <Stack gap={1} data-testid="adoption-receipts">
      <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
        <Typography level="title-sm">Operation receipts for {userId}</Typography>
        <Button size="sm" variant="plain" color="neutral" onClick={onClose} data-testid="adoption-close-receipts">
          Close receipts
        </Button>
      </Stack>
      <Typography level="body-sm">
        Recorded attempts in both periods, newest first. Only operations recorded since attempt coverage began are
        listed, so older successful operations above may have no receipt. Unresolved means no final outcome was recorded
        yet; it is not a failure.
      </Typography>
      {receipts.isPending ? (
        <LoadingState label="Loading operation receipts" />
      ) : receipts.isError ? (
        <ErrorState
          message={receipts.error instanceof Error ? receipts.error.message : 'Operation receipts failed to load.'}
          onRetry={() => void receipts.refetch()}
        />
      ) : (
        <>
          <DataTable<AdoptionReceipt>
            rows={rows}
            getRowId={row => row.id}
            label="Operation receipts"
            onRetry={() => void receipts.refetch()}
            testId="adoption-receipts-table"
            pagination={false}
            empty="No recorded operations for this user and feature in either period."
            columns={[
              { id: 'operation', label: 'Operation ID', render: row => row.operationId },
              {
                id: 'first',
                label: 'First attempt (UTC)',
                width: DATETIME_COLUMN_WIDTH,
                render: row => row.firstAttemptAt.slice(0, 16).replace('T', ' '),
              },
              { id: 'period', label: 'Period', render: row => (row.previous ? 'Previous' : 'Current') },
              { id: 'client', label: 'Client', render: row => row.client },
              { id: 'attempts', label: 'Attempts', numeric: true, render: row => row.attempts },
              {
                id: 'outcome',
                label: 'Outcome',
                render: row =>
                  row.outcome === null
                    ? 'Unresolved'
                    : `${OUTCOME_LABELS[row.outcome]}${row.outcomeReason ? ` (${row.outcomeReason})` : ''}`,
              },
            ]}
          />
          {receipts.hasNextPage && (
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              loading={receipts.isFetchingNextPage}
              onClick={() => void receipts.fetchNextPage()}
              data-testid="adoption-receipts-more"
              sx={{ alignSelf: 'flex-start' }}
            >
              Load more receipts
            </Button>
          )}
        </>
      )}
    </Stack>
  );
}
