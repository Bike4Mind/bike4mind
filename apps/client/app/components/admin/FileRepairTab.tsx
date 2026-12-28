import React, { useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/joy';
import {
  FILE_REPAIR_GROUP_LIMIT,
  FILE_REPAIR_RETRY,
  type FileRepairGroup,
  type VectorizeFailureCause,
} from '@bike4mind/common';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { toast } from 'sonner';
import {
  ActionDialog,
  AdminPageHeader,
  AdminPermissionAction,
  ADMIN_REASON_PRESETS,
  DataTable,
  EmptyState,
  StatStrip,
  StatTile,
  StatusChip,
  useMissingAdminPermission,
  type DataColumn,
} from './shared';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import { useFileRepairSummary, useRetryFileRepairGroup } from '@client/app/hooks/data/fileRepair';
import { getErrorMessage } from '@client/app/utils/error';

dayjs.extend(relativeTime);

const CAUSE_COPY: Record<VectorizeFailureCause, { label: string; withCause: string }> = {
  database: { label: 'Database error', withCause: 'with a database error' },
  provider: { label: 'Embedding provider error', withCause: 'with an embedding provider error' },
  stopped: { label: 'Processing stopped early', withCause: 'where processing stopped early' },
  credits: { label: 'Not enough credits', withCause: 'without enough credits' },
  access: { label: 'Owner limit or access', withCause: 'with an owner limit' },
  other: { label: 'Other error', withCause: 'with another error' },
};

const files = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'file' : 'files'}`;

/** Whole minutes left on the group's hourly limit, or 0 once it has passed. */
const minutesUntil = (iso: string | null) =>
  iso ? Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 60_000)) : 0;

const FileRepairTab: React.FC = () => {
  const summary = useFileRepairSummary();
  const retry = useRetryFileRepairGroup();
  const [confirmingCause, setConfirmingCause] = useState<VectorizeFailureCause | null>(null);
  const missingRetryPermission = useMissingAdminPermission(FILE_REPAIR_RETRY);

  const groups = summary.data?.groups ?? [];
  const totals = summary.data?.totals;
  const confirming = groups.find(group => group.cause === confirmingCause);
  const total = confirming ? confirming.repairing + confirming.gaveUp : 0;
  const retryCount = Math.min(total, FILE_REPAIR_GROUP_LIMIT);
  const retryWait = minutesUntil(confirming?.retryAvailableAt ?? null);
  let blockedReason = missingRetryPermission;
  if (!blockedReason && summary.isError) blockedReason = 'Refresh the file repair counts before retrying.';
  if (!blockedReason && (!retryCount || confirming?.ownerMustAct)) blockedReason = 'This group has no files to retry.';
  if (!blockedReason && retryWait > 0) blockedReason = `This group can be retried again in ${retryWait} min.`;

  const confirmRetry = async (reason: string) => {
    if (!confirming || blockedReason) return;
    try {
      const { retried, failed } = await retry.mutateAsync({ cause: confirming.cause, reason });
      if (failed > 0) {
        toast.warning(`Retrying ${files(retried)}. Could not queue ${files(failed)}.`);
      } else {
        toast.success(`Retrying ${files(retried)}.`);
      }
      setConfirmingCause(null);
    } catch (error) {
      // The server says why (hourly limit, nothing left to retry).
      toast.error('The retry did not start. Try again.', { description: getErrorMessage(error) });
    }
  };

  const columns: DataColumn<FileRepairGroup>[] = [
    { id: 'cause', label: 'Cause', render: group => CAUSE_COPY[group.cause].label, width: '16rem' },
    {
      id: 'repairing',
      label: 'Repairing',
      numeric: true,
      width: '7rem',
      render: group => group.repairing.toLocaleString(),
    },
    { id: 'gaveUp', label: 'Gave up', numeric: true, width: '7rem', render: group => group.gaveUp.toLocaleString() },
    { id: 'oldest', label: 'Oldest', width: '8rem', render: group => dayjs(group.oldestAt).fromNow(true) },
    {
      id: 'next',
      label: 'Next step',
      width: '11rem',
      render: group => <StatusChip tone="neutral" label={group.ownerMustAct ? 'Owner must act' : 'Retry when fixed'} />,
    },
    {
      id: 'action',
      label: '',
      wrap: true,
      width: '9rem',
      render: group => {
        if (group.ownerMustAct) return null;
        const wait = minutesUntil(group.retryAvailableAt);
        return (
          <Stack alignItems="flex-end" gap={0.25}>
            <AdminPermissionAction requirement={FILE_REPAIR_RETRY}>
              {disabled => (
                <Button
                  size="sm"
                  variant="outlined"
                  color="neutral"
                  disabled={disabled || wait > 0}
                  onClick={() => setConfirmingCause(group.cause)}
                  data-testid={`file-repair-retry-${group.cause}-btn`}
                >
                  Retry group
                </Button>
              )}
            </AdminPermissionAction>
            {wait > 0 && (
              <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
                Again in {wait} min
              </Typography>
            )}
          </Stack>
        );
      },
    },
  ];

  const checkAgain = (
    <Button
      variant="outlined"
      color="neutral"
      loading={summary.isFetching}
      onClick={() => void summary.refetch()}
      data-testid="file-repair-check-again-btn"
    >
      Check again
    </Button>
  );
  const checkedAt = summary.data ? dayjs(summary.data.checkedAt).format('HH:mm') : '';

  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="file-repair-tab">
      <AdminPageHeader
        title="File repair"
        description="Files that could not be made searchable, grouped by cause."
        actions={
          <Button
            variant="outlined"
            color="neutral"
            loading={summary.isFetching}
            onClick={() => void summary.refetch()}
            data-testid="file-repair-refresh-btn"
          >
            Refresh
          </Button>
        }
      />
      {totals && (
        <StatStrip aria-label="File repair totals">
          <StatTile label="Repairing automatically" value={totals.repairing} />
          <StatTile label="Ready to retry" value={totals.readyToRetry} />
          <StatTile label="Waiting on the owner" value={totals.waitingOnOwner} />
        </StatStrip>
      )}
      <Box>
        <DataTable<FileRepairGroup>
          rows={groups}
          columns={columns}
          getRowId={group => group.cause}
          rowTestId={group => `file-repair-row-${group.cause}`}
          label="Files that need repair, by cause"
          testId="file-repair-table"
          loading={summary.isPending}
          error={summary.isError ? 'File repair counts failed to load.' : undefined}
          onRetry={() => void summary.refetch()}
          pagination={false}
          minWidth="52rem"
          empty={
            // Repairs that are running have no cause row yet, so the table can be empty with work in flight.
            totals?.repairing ? (
              <EmptyState
                title="Repairs are running"
                description={`${files(totals.repairing)} being repaired now. Last checked ${checkedAt}.`}
                action={checkAgain}
              />
            ) : (
              <EmptyState title="No files need repair" description={`Last checked ${checkedAt}.`} action={checkAgain} />
            )
          }
        />
      </Box>
      <ActionDialog
        open={confirmingCause !== null}
        onClose={() => setConfirmingCause(null)}
        title={
          confirmingCause && retryCount
            ? `Retry ${files(retryCount)} ${CAUSE_COPY[confirmingCause].withCause}?`
            : 'Retry group'
        }
        description={
          <>
            Only the missing parts of each file are processed. Owners are not charged. This cannot be stopped once it
            starts, and this group can be retried again in 1 hour.
            {total > FILE_REPAIR_GROUP_LIMIT && (
              <Box sx={{ mt: 1 }} data-testid="file-repair-retry-capped">
                The oldest {FILE_REPAIR_GROUP_LIMIT} of {files(total)} are retried now.
              </Box>
            )}
          </>
        }
        reasonPresets={ADMIN_REASON_PRESETS.fileRepairRetry}
        confirmLabel={retryCount > 0 ? `Retry ${files(retryCount)}` : 'Retry group'}
        blockedReason={blockedReason}
        onConfirm={confirmRetry}
        pending={retry.isPending}
        data-testid="file-repair-retry-dialog"
      />
    </Stack>
  );
};

export default FileRepairTab;
