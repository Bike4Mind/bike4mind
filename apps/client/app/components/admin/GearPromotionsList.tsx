import { useState } from 'react';
import { Alert, Button, ListItemContent, MenuItem, Stack, Typography } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import { EMAIL_CAMPAIGNS_BROAD_SEND, EMAIL_CAMPAIGNS_READ, meetsAdminPermissionRequirement } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import {
  useChannelPromotions,
  useTransitionCampaignBonus,
  type PromotionListRow,
} from '@client/app/hooks/data/gearPromotions';
import { getErrorMessage } from '@client/app/utils/error';
import {
  ActionDialog,
  AdminPageHeader,
  DataTable,
  EmptyState,
  InlineBar,
  RowActionsMenu,
  StatusChip,
  useUndoToast,
  type DataColumn,
} from './shared';
import { AdminPermissionGate } from './shared/MissingPermission';
import { adminSearchForTab, campaignRewardSearch, type AdminSearch } from './adminTabParams';
import { ADMIN_EMAIL_MARKETING_TAB_SLUG } from './email/emailMarketingSearch';
import {
  actionCopy,
  formatNumber,
  formatWindow,
  effectiveStatus,
  isRunning,
  statusOf,
} from './email/reward/rewardModel';

const SEND_PERMISSION_REASON = 'Needs the email send permission.';

const bonusTitle = (row: PromotionListRow) => row.title ?? `${actionCopy(row.action).name} bonus`;
const statusOfRow = (row: PromotionListRow) =>
  statusOf({ status: row.status, endsAt: row.endsAt, claimBy: row.claimBy, stats: { fullyClaimed: row.fullyClaimed } });
/** Pause, Resume and End apply to a running bonus that can still be claimed and has room left, as in the campaign's Reward section. */
const canChange = (row: PromotionListRow) => isRunning(effectiveStatus(row)) && !row.fullyClaimed;

/**
 * Every campaign bonus in one list, under the gears table in Manage Gears. A row opens its campaign's
 * Reward section, where bonuses are created and edited; this list only pauses, resumes and ends them.
 */
export function GearPromotionsList() {
  return (
    <Stack gap={1.5} sx={{ minWidth: 0 }} data-testid="manage-gears-promotions">
      <AdminPageHeader
        level="section"
        title="Promotions"
        description="Bonuses attached to email campaigns. Add one from a campaign's Reward section."
      />
      <AdminPermissionGate requirement={EMAIL_CAMPAIGNS_READ}>
        <PromotionsTable />
      </AdminPermissionGate>
    </Stack>
  );
}

function PromotionsTable() {
  const navigate = useNavigate();
  const { currentUser } = useUser();
  const canSend = meetsAdminPermissionRequirement(currentUser, EMAIL_CAMPAIGNS_BROAD_SEND);
  const query = useChannelPromotions('email');
  const transition = useTransitionCampaignBonus({ channel: 'email' });
  const showUndoToast = useUndoToast();
  const [actionError, setActionError] = useState<string | null>(null);
  const [ending, setEnding] = useState<PromotionListRow | null>(null);
  const [endError, setEndError] = useState<string | null>(null);

  const openCampaign = (row: PromotionListRow) => {
    if (row.campaignName === null) return;
    void navigate({
      to: '/admin',
      search: (previous: AdminSearch) => campaignRewardSearch(previous, row.campaignRef.id),
    });
  };

  const openCampaigns = () =>
    void navigate({
      to: '/admin',
      search: (previous: AdminSearch) => ({
        ...adminSearchForTab(previous, ADMIN_EMAIL_MARKETING_TAB_SLUG),
        emailView: 'campaigns' as const,
      }),
    });

  const pauseOrResume = async (row: PromotionListRow) => {
    setActionError(null);
    const kind = row.status === 'paused' ? 'resume' : 'pause';
    try {
      await transition.mutateAsync({ id: row.id, transition: kind });
      showUndoToast({
        message: kind === 'pause' ? 'Bonus paused.' : 'Bonus resumed.',
        onUndo: async () => {
          await transition.mutateAsync({ id: row.id, transition: kind === 'pause' ? 'resume' : 'pause' });
        },
      });
    } catch (error) {
      setActionError(getErrorMessage(error));
    }
  };

  const confirmEnd = async () => {
    if (!ending) return;
    setEndError(null);
    try {
      await transition.mutateAsync({ id: ending.id, transition: 'end' });
      setEnding(null);
      showUndoToast({ message: 'Bonus ended.' });
    } catch (error) {
      setEndError(getErrorMessage(error));
    }
  };

  const sendItem = (row: PromotionListRow, testId: string, label: string, onClick: () => void, danger = false) => (
    <MenuItem
      color={danger ? 'danger' : undefined}
      disabled={!canSend || transition.isPending}
      onClick={onClick}
      data-testid={`manage-gears-promotion-${testId}-${row.key}`}
    >
      <ListItemContent>
        {label}
        {!canSend && (
          <Typography level="body-xs" textColor="text.tertiary">
            {SEND_PERMISSION_REASON}
          </Typography>
        )}
      </ListItemContent>
    </MenuItem>
  );

  const columns: DataColumn<PromotionListRow>[] = [
    {
      id: 'bonus',
      label: 'Bonus',
      width: '11rem',
      render: row => (
        <Stack sx={{ minWidth: 0 }}>
          <Typography level="title-sm" noWrap title={bonusTitle(row)}>
            {bonusTitle(row)}
          </Typography>
          <Typography level="body-xs" noWrap title={row.key} sx={{ fontFamily: 'monospace' }}>
            {row.key}
          </Typography>
        </Stack>
      ),
    },
    { id: 'action', label: 'Action', width: '6rem', render: row => actionCopy(row.action).name },
    {
      id: 'campaign',
      label: 'Campaign',
      width: '10rem',
      wrap: true,
      render: row =>
        row.campaignName ?? (
          <Typography level="body-sm" textColor="text.tertiary" fontStyle="italic">
            Deleted campaign
          </Typography>
        ),
    },
    {
      id: 'window',
      label: 'Window',
      width: '11rem',
      render: row => formatWindow(row.startsAt, row.endsAt, row.timeZone),
    },
    {
      id: 'claims',
      label: 'Claims',
      width: '4.5rem',
      numeric: true,
      render: row => (row.status === 'draft' ? '-' : formatNumber(row.claims)),
    },
    {
      id: 'limit',
      label: 'Limit',
      width: '6rem',
      render: row => (row.firstN === null ? 'Everyone' : `First ${formatNumber(row.firstN)}`),
    },
    {
      id: 'spend',
      label: 'Paid / max spend',
      width: '9.5rem',
      render: row => (
        <Stack gap={0.5} sx={{ minWidth: 0 }}>
          <InlineBar value={row.paidCredits} max={row.maxSpend} />
          <Typography level="body-xs" sx={{ fontVariantNumeric: 'tabular-nums' }}>
            {formatNumber(row.paidCredits)} / {formatNumber(row.maxSpend)}
          </Typography>
        </Stack>
      ),
    },
    {
      id: 'status',
      label: 'Status',
      width: '7.5rem',
      render: row => {
        const { tone, label } = statusOfRow(row);
        return <StatusChip tone={tone} label={label} data-testid={`manage-gears-promotion-status-${row.key}`} />;
      },
    },
  ];

  return (
    <Stack gap={1} sx={{ minWidth: 0 }}>
      {actionError && (
        <Alert color="danger" variant="soft" data-testid="manage-gears-promotions-error">
          {actionError}
        </Alert>
      )}
      <DataTable
        label="Promotions"
        testId="manage-gears-promotions-table"
        rows={query.data ?? []}
        columns={columns}
        getRowId={row => row.id}
        rowTestId={row => `manage-gears-promotion-row-${row.key}`}
        loading={query.isPending}
        error={query.isError ? 'Could not load promotions.' : undefined}
        onRetry={() => void query.refetch()}
        onRowActivate={openCampaign}
        rowActions={row => (
          <RowActionsMenu
            testId={`manage-gears-promotion-actions-${row.key}`}
            ariaLabel={`Actions for ${row.key}`}
            stopRowClick
          >
            <MenuItem
              disabled={row.campaignName === null}
              onClick={() => openCampaign(row)}
              data-testid={`manage-gears-promotion-open-${row.key}`}
            >
              Open campaign
            </MenuItem>
            {canChange(row) &&
              (row.status === 'paused'
                ? sendItem(row, 'resume', 'Resume bonus', () => void pauseOrResume(row))
                : sendItem(row, 'pause', 'Pause bonus', () => void pauseOrResume(row)))}
            {canChange(row) &&
              sendItem(
                row,
                'end',
                'End bonus',
                () => {
                  setEndError(null);
                  setEnding(row);
                },
                true
              )}
          </RowActionsMenu>
        )}
        // Fixed columns (65.5rem) plus the actions column. Keep it within the 69rem a 1440 px screen
        // leaves beside the sidebar, or the row menu ends up off screen.
        minWidth="69rem"
        maxHeight="none"
        pagination={false}
        empty={
          <EmptyState
            title="No promotions yet"
            description="Add a bonus from a campaign's Reward section."
            action={
              <Button
                variant="outlined"
                onClick={openCampaigns}
                data-testid="manage-gears-promotions-open-campaigns-btn"
              >
                Open email campaigns
              </Button>
            }
          />
        }
      />
      {ending && (
        <ActionDialog
          open
          onClose={() => setEnding(null)}
          title="End bonus"
          description="No one can claim it after this. Claims already paid stay paid."
          reasonPresets={[]}
          reasonRequired={false}
          confirmLabel="End bonus"
          tone="danger"
          pending={transition.isPending}
          onConfirm={confirmEnd}
          data-testid="manage-gears-promotion-end-dialog"
        >
          {endError && (
            <Alert color="danger" variant="soft" data-testid="manage-gears-promotion-end-error">
              {endError}
            </Alert>
          )}
        </ActionDialog>
      )}
    </Stack>
  );
}
