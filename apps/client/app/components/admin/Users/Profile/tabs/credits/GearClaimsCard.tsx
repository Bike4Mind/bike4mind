import React, { useEffect, useRef, useState } from 'react';
import { Alert, Box, ListItemContent, ListItemDecorator, MenuItem, Stack, Typography } from '@mui/joy';
import RestartAltOutlinedIcon from '@mui/icons-material/RestartAltOutlined';
import { toast } from 'sonner';
import type { AdminGearClaim } from '@bike4mind/common';
import { useAdminGearClaims, useAdminResetGearClaim } from '@client/app/hooks/data/adminGearClaims';
import { useAdminCreditSummary } from '@client/app/hooks/data/adminUserCredits';
import { getErrorMessage } from '@client/app/utils/error';
import {
  ActionDialog,
  DataTable,
  RelativeTime,
  RowActionsMenu,
  SectionCard,
  StatusChip,
  useMissingAdminPermission,
  type DataColumn,
} from '../../../../shared';
import { adminFocus } from '../../../../shared/adminStyles';
import { formatCredits } from '../../actions/creditAdjustment';
import type { AdminUserProfile } from '../../userProfileModel';

const REASON_MIN_LENGTH = 5;

const KIND_LABEL = { gear: 'Gear reward', promotion: 'Campaign bonus' } as const;
const DIALOG_TITLE = { gear: 'Reset gear reward claim', promotion: 'Reset campaign bonus claim' } as const;
const STATUS_CHIP = {
  paid: { label: 'Paid', tone: 'good' },
  queued: { label: 'Queued', tone: 'neutral' },
  reset: { label: 'Reset', tone: 'neutral' },
} as const;

const claimId = ({ kind, key }: AdminGearClaim) => `${kind}-${key}`;

const COLUMNS: DataColumn<AdminGearClaim>[] = [
  {
    id: 'item',
    label: 'Item',
    wrap: true,
    render: claim => (
      <Stack>
        <Typography level="body-sm" sx={{ color: 'inherit' }}>
          {claim.title}
        </Typography>
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
          {KIND_LABEL[claim.kind]}
        </Typography>
      </Stack>
    ),
  },
  {
    id: 'credits',
    label: 'Credits',
    numeric: true,
    width: '7rem',
    render: claim => (
      <>
        {formatCredits(claim.credits)}
        {claim.expiredCredits ? (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            {formatCredits(claim.expiredCredits)} expired
          </Typography>
        ) : null}
      </>
    ),
  },
  { id: 'status', label: 'Status', width: '7rem', render: claim => <StatusChip {...STATUS_CHIP[claim.status]} /> },
  {
    id: 'claimed',
    label: 'Claimed',
    width: '10rem',
    render: claim => <RelativeTime at={new Date(claim.claimedAt)} />,
  },
];

const ResetMenu: React.FC<{ claim: AdminGearClaim; onReset: () => void }> = ({ claim, onReset }) => (
  <RowActionsMenu
    testId={`user-gear-claim-actions-${claimId(claim)}`}
    ariaLabel={`Actions for ${claim.title}`}
    stopRowClick
  >
    <MenuItem
      disabled={!claim.resettable}
      title={claim.blockedReason ?? undefined}
      onClick={claim.resettable ? onReset : undefined}
      data-testid={`user-gear-claim-reset-${claimId(claim)}`}
      // Joy drops pointer events on a disabled item, which would also hide its title.
      sx={{ maxWidth: '20rem', '&.Mui-disabled': { pointerEvents: 'auto', cursor: 'default' } }}
    >
      <ListItemDecorator>
        <RestartAltOutlinedIcon sx={{ fontSize: 16 }} />
      </ListItemDecorator>
      <ListItemContent>
        Reset claim
        {claim.blockedReason && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted', whiteSpace: 'normal' }}>
            {claim.blockedReason}
          </Typography>
        )}
      </ListItemContent>
    </MenuItem>
  </RowActionsMenu>
);

const ResetDialog: React.FC<{
  user: AdminUserProfile;
  claim: AdminGearClaim;
  onClose: () => void;
  onDone: () => void;
}> = ({ user, claim, onClose, onDone }) => {
  const reset = useAdminResetGearClaim(user.id);
  const summary = useAdminCreditSummary(user.id);
  const balance = summary.data?.balance ?? user.currentCredits ?? 0;
  const paid = claim.status === 'paid';
  const expired = claim.expiredCredits ?? 0;
  const takeBack = claim.credits - expired;
  const amount = formatCredits(takeBack);
  const preview = !paid
    ? 'Not paid yet. The held reward is cancelled and nothing is taken back.'
    : takeBack === 0 && expired > 0
      ? `All ${formatCredits(expired)} credits already expired, so nothing is taken back.`
      : `Credits taken back: ${amount}.${expired > 0 ? ` The other ${formatCredits(expired)} already expired.` : ''} Their balance goes from ${formatCredits(balance)} to ${formatCredits(balance - takeBack)}.`;

  const confirm = async (reason: string) => {
    try {
      const result = await reset.mutateAsync({ kind: claim.kind, key: claim.key, reason });
      if (result.outcome === 'nothing_to_reset') {
        toast.info('Nothing to reset. This claim was already reset.');
      } else {
        // The server's outcome, not the row's: a queued claim may have been paid since the list loaded.
        toast.success(
          result.was === 'paid'
            ? `Claim reset. ${formatCredits(result.creditsTakenBack)} credits taken back.${result.creditsExpired ? ` ${formatCredits(result.creditsExpired)} had already expired.` : ''}`
            : 'Claim reset.'
        );
      }
      onDone();
    } catch (error) {
      toast.error(`Could not reset the claim. ${getErrorMessage(error)}`);
      throw error;
    }
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={DIALOG_TITLE[claim.kind]}
      description={`${claim.title} for ${user.email || user.name}. The user can claim it again after this.`}
      reasonPresets={[]}
      reasonMinLength={REASON_MIN_LENGTH}
      reasonPlaceholder="Why is this claim being reset? (QA retest, wrong claim, ...)"
      reasonHint={`Write at least ${REASON_MIN_LENGTH} characters.`}
      reasonAutoFocus
      confirmLabel={paid && !(expired > 0 && takeBack === 0) ? `Reset and take back ${amount} credits` : 'Reset claim'}
      tone="danger"
      pending={reset.isPending}
      onConfirm={confirm}
      data-testid="user-gear-claim-reset-dialog"
    >
      <Stack gap={0.5} data-testid="user-gear-claim-reset-preview">
        <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
          {preview}
        </Typography>
        {claim.kind === 'promotion' && (
          <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
            The campaign&apos;s claim count and spend each drop by this claim.
          </Typography>
        )}
      </Stack>
      {reset.isError && (
        <Alert color="danger" variant="soft" role="alert" data-testid="user-gear-claim-reset-error">
          {getErrorMessage(reset.error)}
        </Alert>
      )}
    </ActionDialog>
  );
};

/** The gear rewards and campaign bonuses this user claimed, each of which an admin can reset for a retest. */
export const GearClaimsCard: React.FC<{ user: AdminUserProfile }> = ({ user }) => {
  const claims = useAdminGearClaims(user.id);
  const canReset = useMissingAdminPermission('gears:reset_claims') === null;
  const [resetting, setResetting] = useState<AdminGearClaim | null>(null);
  const [refocus, setRefocus] = useState(false);
  const regionRef = useRef<HTMLDivElement>(null);
  // A queued claim can be paid while its dialog is open; one already reset keeps the row it was opened from.
  const current =
    resetting &&
    (claims.data?.find(claim => claimId(claim) === claimId(resetting) && claim.status !== 'reset') ?? resetting);

  // A reset row loses the menu the dialog returns focus to, at once or on a later refetch, so focus the
  // region around the table, which also outlives the table's error state.
  useEffect(() => {
    if (!refocus) return;
    regionRef.current?.focus();
    setRefocus(false);
  }, [refocus]);

  return (
    <SectionCard title="Gear rewards and bonuses" body="custom" data-testid="user-gear-claims-card">
      <Typography level="body-sm" sx={{ px: 2, py: 1.5, color: 'admin.inkMuted' }}>
        Claims this user has made. Resetting one lets them claim it again.
      </Typography>
      <Box
        ref={regionRef}
        role="group"
        aria-label="Gear rewards and bonuses"
        tabIndex={-1}
        sx={{ ...adminFocus, borderBottomLeftRadius: 'inherit', borderBottomRightRadius: 'inherit' }}
        data-testid="user-gear-claims-region"
      >
        <DataTable
          rows={claims.data ?? []}
          columns={COLUMNS}
          getRowId={claimId}
          label="Gear rewards and bonuses"
          loading={claims.isLoading}
          error={claims.isError ? 'Gear claims could not be loaded.' : undefined}
          onRetry={() => void claims.refetch()}
          empty={
            <Typography level="body-sm" sx={{ p: 2, color: 'admin.inkMuted' }}>
              This user has not claimed any gear rewards or bonuses.
            </Typography>
          }
          testId="user-gear-claims-table"
          rowTestId={claim => `user-gear-claim-row-${claimId(claim)}`}
          isRowMuted={claim => claim.status === 'reset'}
          rowActions={
            canReset
              ? claim =>
                  claim.status === 'reset' ? null : <ResetMenu claim={claim} onReset={() => setResetting(claim)} />
              : undefined
          }
          framed={false}
        />
      </Box>
      {current && (
        <ResetDialog
          user={user}
          claim={current}
          onClose={() => setResetting(null)}
          onDone={() => {
            setResetting(null);
            setRefocus(true);
          }}
        />
      )}
    </SectionCard>
  );
};
