import React, { useRef, useState } from 'react';
import { Box, Button, Link, Sheet, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { DETECTION_LINK_SPEND_DAYS, type SuspensionReasonCategory, type UserDetectionLinks } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { useUserDetectionLinks } from '@client/app/hooks/data/adminUserTimeline';
import { updateUserToServer } from '@client/app/utils/userAPICalls';
import { isStepUpCancelled } from '@client/app/utils/stepUpInterceptor';
import {
  ActionDialog,
  ADMIN_REASON_PRESETS,
  DataTable,
  RelativeTime,
  SectionCard,
  StatusChip,
  undoAdminReason,
  useUndoToast,
  type DataColumn,
} from '../../shared';
import { DETECTOR_LABELS } from '../../shadowDetectorLabels';
import { VERDICT_DISPLAY } from '../../ShadowDetectionsTab';
import { SameMailboxChip } from '../../SameMailboxChip';
import { formatCredits } from './actions/creditAdjustment';
import { useOpenUserProfile } from './useOpenUserProfile';
import { adminUpdateErrorMessage, type AdminUserUpdate } from './actions/useAdminUserUpdate';
import { isApprovalPending, notifyApprovalSubmitted } from '@client/app/hooks/data/adminApprovals';
import { SUSPENSION_CATEGORY_REQUIRED, SuspensionCategoryField } from './actions/SuspensionCategoryField';
import { BALANCE_REFRESH_FAILED } from './actions/useRefreshedUser';
import { ZeroCreditsField, useCanZeroCredits } from './actions/ZeroCreditsField';

type LinkedAccount = UserDetectionLinks['accounts'][number];

/** An account this action suspended, with the credits it removed, which its Undo gives back. */
type SuspendedAccount = LinkedAccount & { removedCredits: number };

/** Reasons that mean the balance was obtained or used abusively, so "Also set credits to 0" starts ticked. */
const ZERO_CREDITS_BY_DEFAULT: ReadonlySet<SuspensionReasonCategory> = new Set([
  'multiple_accounts',
  'automated_misuse',
]);

const accountLabel = (account: Pick<LinkedAccount, 'id' | 'name' | 'email'>) =>
  account.name || account.email || account.id;

const accountNoun = (count: number) => (count === 1 ? 'account' : 'accounts');

/** Runs one single-account admin update per account, so each gets its own audit entry and detection grading. */
async function updateEach<Account extends LinkedAccount, Done>(
  accounts: readonly Account[],
  updateOne: (account: Account) => Promise<Done>,
  shouldStop: () => boolean = () => false
): Promise<{ done: Done[]; failed: Account[] }> {
  const done: Done[] = [];
  const failed: Account[] = [];
  // One at a time: the first request may ask for step-up, and the rest reuse it. A stop (the admin
  // canceled) leaves the accounts not yet sent untouched; a request already sent still lands.
  for (const account of accounts) {
    if (shouldStop()) break;
    try {
      done.push(await updateOne(account));
    } catch (error) {
      if (isStepUpCancelled(error)) throw error;
      failed.push(account);
    }
  }
  return { done, failed };
}

/** The suspend and the credit removal ride one request, so both land or neither does. */
async function suspendAccount(
  account: LinkedAccount,
  { category, reason, zeroCredits }: { category: SuspensionReasonCategory; reason: string; zeroCredits: boolean }
): Promise<SuspendedAccount> {
  const update: AdminUserUpdate & { deferLinkPropagation: boolean } = {
    isBanned: true,
    statusChangeReason: reason,
    suspensionReasonCategory: category,
    // Defers this account's linked-account alert; propagateOnce sends one for the whole action.
    deferLinkPropagation: true,
    // Only a positive listed balance: setting a negative one to 0 would grant credits.
    ...(zeroCredits && account.balance > 0 && { currentCredits: 0, creditReason: reason }),
  };
  const response: { appliedCreditDelta?: number } | undefined = await updateUserToServer(account.id, update);
  // What the server removed, not the balance listed here, which may have moved since it was loaded.
  return { ...account, removedCredits: Math.max(0, -(response?.appliedCreditDelta ?? 0)) };
}

/** Reinstates one account; undoSuspension removes the suspend's detection grades instead of flipping them. */
async function undoSuspend(account: SuspendedAccount, reason: string): Promise<void> {
  const update: AdminUserUpdate = { isBanned: false, statusChangeReason: reason, undoSuspension: true };
  await updateUserToServer(account.id, update);
}

/** Tells the admin which reinstated accounts still have a balance of 0, and how to finish by hand. */
function warnCreditsNotGivenBack(accounts: readonly SuspendedAccount[]): void {
  if (accounts.length === 0) return;
  const [first] = accounts;
  const message =
    accounts.length === 1
      ? `${accountLabel(first)} was reinstated, but its ${formatCredits(first.removedCredits)} credits were not given back. Give them back with Adjust credits.`
      : `${accounts.length} accounts were reinstated, but their credits were not given back: ${accounts
          .map(account => `${accountLabel(account)} (${formatCredits(account.removedCredits)})`)
          .join(', ')}. Give them back with Adjust credits on each account.`;
  toast.warning(message, { duration: Infinity });
}

/**
 * One linked-account alert for every account this action suspended, naming only links outside it.
 * Best effort: the suspends have landed, and a failure here is logged server-side.
 */
async function propagateOnce(accounts: readonly LinkedAccount[]): Promise<void> {
  if (accounts.length === 0) return;
  try {
    await api.post('/api/admin/users/linked-suspend-propagation', { userIds: accounts.map(account => account.id) });
  } catch {
    toast.warning('The linked-account check for these suspensions did not run. Check linked accounts by hand.');
  }
}

const SuspendLinkedDialog: React.FC<{
  accounts: readonly LinkedAccount[];
  /** The listed balances are being read again, or that read failed. */
  refreshing: boolean;
  refreshFailed: boolean;
  onClose: () => void;
  onDone: () => void;
}> = ({ accounts, refreshing, refreshFailed, onClose, onDone }) => {
  const queryClient = useQueryClient();
  const showUndo = useUndoToast();
  const [failed, setFailed] = useState<LinkedAccount[]>([]);
  const [category, setCategory] = useState<SuspensionReasonCategory | null>(null);
  // Accounts suspended by an earlier attempt of this dialog: a retry skips them, and undo covers them.
  const [suspended, setSuspendedAccounts] = useState<SuspendedAccount[]>([]);
  // Null until the admin touches the box; until then it follows the reason shown to the user.
  const [zeroCreditsChoice, setZeroCreditsChoice] = useState<boolean | null>(null);
  const canZeroCredits = useCanZeroCredits();
  const zeroCredits = canZeroCredits && (zeroCreditsChoice ?? (!!category && ZERO_CREDITS_BY_DEFAULT.has(category)));
  const remaining = accounts.filter(account => !suspended.some(done => done.id === account.id));
  const withCredits = remaining.filter(account => account.balance > 0);
  const totalCredits = withCredits.reduce((total, account) => total + account.balance, 0);
  const propagated = useRef(false);
  const inFlight = useRef(false);
  const closed = useRef(false);
  const finish = (done: readonly LinkedAccount[]) => {
    if (propagated.current) return;
    propagated.current = true;
    void propagateOnce(done);
  };
  // Closing after a partial failure still propagates for the accounts that were suspended.
  const close = () => {
    closed.current = true;
    if (!inFlight.current) finish(suspended);
    onClose();
  };

  const showSuspendedUndo = (allDone: SuspendedAccount[], reason: string, message: string) => {
    let undoPending = allDone;
    showUndo({
      message: `${message} Undo does not restore API keys or canceled subscriptions.`,
      // Two requests per account, as in SuspendDialog: the give-back is a normal admin grant under the
      // grant cap, and a refused grant must not keep the account suspended.
      onUndo: async () => {
        const undoReason = undoAdminReason(reason);
        const notGivenBack: SuspendedAccount[] = [];
        const refusals = new Set<string>();
        const undoOne = async (account: SuspendedAccount) => {
          await undoSuspend(account, undoReason);
          // Dropped at once, not after the loop: a retry must never grant this account's credits again.
          undoPending = undoPending.filter(pending => pending.id !== account.id);
          if (account.removedCredits === 0) return;
          const giveBack: AdminUserUpdate = { creditDelta: account.removedCredits, creditReason: undoReason };
          try {
            const response: unknown = await updateUserToServer(account.id, giveBack);
            if (isApprovalPending(response)) notifyApprovalSubmitted(queryClient);
          } catch (error) {
            notGivenBack.push(account);
            if (!isStepUpCancelled(error)) refusals.add(adminUpdateErrorMessage(error, 'The credits were not saved.'));
          }
        };
        let result;
        try {
          result = await updateEach(undoPending, undoOne);
        } finally {
          onDone();
          refusals.forEach(refusal => toast.error(refusal));
          warnCreditsNotGivenBack(notGivenBack);
        }
        if (result.failed.length > 0)
          throw new Error(
            `${result.failed.length} of ${allDone.length} accounts were not reinstated. Undo again to retry them.`
          );
      },
    });
  };

  const handleConfirm = async (reason: string) => {
    if (!category) return;
    inFlight.current = true;
    let result;
    try {
      result = await updateEach(
        remaining,
        account => suspendAccount(account, { category, reason, zeroCredits }),
        () => closed.current
      );
    } finally {
      inFlight.current = false;
    }
    const allDone = [...suspended, ...result.done];
    if (closed.current) {
      // Canceled mid-run: the accounts already sent are suspended and audited, so the action still ends
      // with a refresh, its one alert and an Undo for them; the accounts not yet sent were left alone.
      finish(allDone);
      onDone();
      if (allDone.length > 0)
        showSuspendedUndo(
          allDone,
          reason,
          `Canceled: ${allDone.length} of ${accounts.length} linked accounts were suspended before you canceled.`
        );
      return;
    }
    setSuspendedAccounts(allDone);
    setFailed(result.failed);
    onDone();
    if (result.failed.length > 0) {
      toast.error(
        `${result.failed.length} of ${accounts.length} accounts were not suspended. Confirm again to retry them.`
      );
      // Keeps the dialog open on the failures; the ones that landed are already suspended and audited.
      throw new Error(`${result.failed.length} of ${accounts.length} accounts were not suspended`);
    }
    finish(allDone);
    onClose();
    showSuspendedUndo(allDone, reason, `${allDone.length} linked ${accountNoun(allDone.length)} suspended.`);
  };

  return (
    <ActionDialog
      open
      onClose={close}
      title={`Suspend ${accounts.length} linked ${accountNoun(accounts.length)}?`}
      description="Each account is suspended on its own, exactly as from its profile: it is signed out everywhere, its API keys are revoked, its live Stripe subscriptions are canceled with no refund, and each gets its own admin log entry. An abuse reason also grades the detections that name it. One linked-account alert covers the whole action and leaves these accounts out. Their data is kept."
      reasonPresets={ADMIN_REASON_PRESETS.suspension}
      confirmLabel={`Suspend ${accounts.length} ${accountNoun(accounts.length)}`}
      tone="danger"
      // Suspending alone needs no balance; only the credit removal does.
      blockedReason={
        !category ? SUSPENSION_CATEGORY_REQUIRED : zeroCredits && refreshFailed ? BALANCE_REFRESH_FAILED : null
      }
      pending={refreshing}
      onConfirm={handleConfirm}
      // handleConfirm checks `closed` between accounts, so Cancel mid-run stops the ones not yet sent.
      cancelStopsWrite
      data-testid="suspend-linked-dialog"
    >
      <SuspensionCategoryField value={category} onChange={setCategory} testIdPrefix="suspend-linked-dialog" />
      <Sheet
        variant="outlined"
        sx={{
          borderRadius: 'md',
          bgcolor: 'admin.surface',
          borderColor: 'admin.border',
          maxHeight: 240,
          overflow: 'auto',
        }}
        data-testid="suspend-linked-dialog-accounts"
      >
        {accounts.map(account => (
          <Stack
            key={account.id}
            direction="row"
            justifyContent="space-between"
            // On a narrow screen the figures drop below the name instead of cutting it short.
            flexWrap="wrap"
            columnGap={1}
            sx={{ px: 1.5, py: 0.75, borderBottom: '1px solid', borderColor: 'admin.border' }}
          >
            <Typography level="body-sm" noWrap>
              {accountLabel(account)}
            </Typography>
            <Stack direction="row" gap={1} alignItems="center" flexShrink={0}>
              {failed.some(item => item.id === account.id) && <StatusChip tone="bad" label="Failed" />}
              {suspended.some(item => item.id === account.id) && <StatusChip tone="good" label="Suspended" />}
              <Typography level="body-xs" sx={{ color: 'admin.inkMuted', fontVariantNumeric: 'tabular-nums' }}>
                {formatCredits(account.spent)} spent, {formatCredits(account.balance)}{' '}
                {account.balance === 1 ? 'credit' : 'credits'}, {account.activeApiKeys}{' '}
                {account.activeApiKeys === 1 ? 'key' : 'keys'}
              </Typography>
            </Stack>
          </Stack>
        ))}
      </Sheet>
      <ZeroCreditsField
        checked={zeroCredits}
        onChange={setZeroCreditsChoice}
        helperText={
          totalCredits > 0
            ? `Removes ${formatCredits(totalCredits)} credits across ${withCredits.length} ${accountNoun(withCredits.length)}.`
            : undefined
        }
        testIdPrefix="suspend-linked-dialog"
      />
    </ActionDialog>
  );
};

const DetectionList: React.FC<{ detections: UserDetectionLinks['detections'] }> = ({ detections }) => (
  <Stack gap={0.75} sx={{ px: 2, py: 1.5 }} data-testid="detection-links-detections">
    {detections.map(detection => {
      const verdict = detection.verdict ? VERDICT_DISPLAY[detection.verdict] : null;
      return (
        <Stack key={detection.id} direction="row" gap={1} alignItems="center" flexWrap="wrap">
          <StatusChip tone="neutral" label={DETECTOR_LABELS[detection.detector]} />
          <Typography level="body-sm">{detection.summary}</Typography>
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            <RelativeTime at={detection.detectedAt} />
          </Typography>
          {verdict ? (
            <StatusChip tone={verdict.tone} label={verdict.label} />
          ) : (
            <StatusChip tone="warn" label="Unreviewed" />
          )}
        </Stack>
      );
    })}
  </Stack>
);

/**
 * Accounts that cohort shadow detections name together with this user, with one action to suspend the
 * ones still active. Renders nothing for a user no cohort detection names.
 */
export const DetectionLinkedAccountsCard: React.FC<{ userId: string }> = ({ userId }) => {
  const links = useUserDetectionLinks(userId);
  const openProfile = useOpenUserProfile();
  const queryClient = useQueryClient();
  const [suspending, setSuspending] = useState(false);

  if (!links.isError && !links.data?.detections.length && !links.data?.accounts.length) return null;

  const accounts = links.data?.accounts ?? [];
  const suspendable = accounts.filter(account => !account.isBanned);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    void queryClient.invalidateQueries({ queryKey: ['users'] });
  };

  const columns: DataColumn<LinkedAccount>[] = [
    {
      id: 'account',
      label: 'Account',
      sortValue: account => accountLabel(account).toLowerCase(),
      render: account => (
        <Stack direction="row" gap={1} alignItems="center" minWidth={0}>
          <Link
            component="button"
            type="button"
            level="body-sm"
            onClick={() => void openProfile(account.id)}
            title={accountLabel(account)}
            sx={{
              display: 'block',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              textAlign: 'left',
            }}
            data-testid="detection-links-account-link"
          >
            {accountLabel(account)}
          </Link>
          {account.sameMailbox && (
            <SameMailboxChip label="Same mailbox" testId={`detection-links-same-mailbox-${account.id}`} />
          )}
          {account.blocked && (
            <Box sx={{ flexShrink: 0 }}>
              <StatusChip tone="bad" label={account.isBanned ? 'Suspended' : 'Blocked'} />
            </Box>
          )}
        </Stack>
      ),
    },
    {
      id: 'signedUp',
      label: 'Signed up',
      width: '8rem',
      sortValue: account => account.signedUpAt?.getTime() ?? 0,
      render: account => (account.signedUpAt ? <RelativeTime at={account.signedUpAt} /> : '-'),
    },
    {
      id: 'spent',
      label: `Spent (${DETECTION_LINK_SPEND_DAYS}d)`,
      numeric: true,
      width: '8.5rem',
      sortValue: account => account.spent,
      render: account => formatCredits(account.spent),
    },
    {
      id: 'balance',
      label: 'Balance',
      numeric: true,
      width: '7rem',
      sortValue: account => account.balance,
      render: account => formatCredits(account.balance),
    },
    {
      id: 'keys',
      label: 'API keys',
      numeric: true,
      width: '6rem',
      sortValue: account => account.activeApiKeys,
      render: account => account.activeApiKeys,
    },
  ];

  return (
    <SectionCard
      title="Linked by detections"
      body="custom"
      action={
        suspendable.length > 0 && (
          // Outlined danger opens the flow; the solid confirm lives in the dialog (DESIGN_GUIDE.md).
          <Button
            size="sm"
            variant="outlined"
            color="danger"
            onClick={() => {
              // The dialog totals and removes these balances, so read them again rather than trust the cache.
              void links.refetch();
              setSuspending(true);
            }}
            sx={{ minHeight: 30 }}
            data-testid="detection-links-suspend-all-btn"
          >
            Suspend all linked ({suspendable.length})
          </Button>
        )
      }
      data-testid="user-profile-detection-links"
    >
      {!!links.data?.detections.length && <DetectionList detections={links.data.detections} />}
      <DataTable
        rows={accounts}
        columns={columns}
        getRowId={account => account.id}
        label="Accounts linked by detections"
        loading={links.isLoading}
        error={links.isError ? 'Linked accounts could not be loaded.' : undefined}
        onRetry={() => void links.refetch()}
        empty={
          <Typography level="body-sm" sx={{ p: 2, color: 'admin.inkMuted' }}>
            No other account is named by these detections.
          </Typography>
        }
        pagination={false}
        minWidth="46rem"
        testId="detection-links-table"
        framed={false}
        rowTestId={account => `detection-links-row-${account.id}`}
      />
      {links.data?.truncated && (
        <Typography
          level="body-xs"
          sx={{ px: 2, py: 1.5, color: 'admin.inkMuted', borderTop: '1px solid', borderColor: 'admin.border' }}
        >
          More accounts are linked than shown. Open the detections page for the full groups.
        </Typography>
      )}
      {suspending && (
        <SuspendLinkedDialog
          accounts={suspendable}
          refreshing={links.isFetching}
          refreshFailed={links.isError}
          onClose={() => setSuspending(false)}
          onDone={refresh}
        />
      )}
    </SectionCard>
  );
};
