import { useEffect, useMemo, useState } from 'react';
import { Checkbox, FormControl, FormLabel, Input, Skeleton, Stack, Typography } from '@mui/joy';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import {
  ADMIN_USERS_BULK_ACTION_PERMISSIONS,
  ADMIN_USERS_BULK_MAX,
  ADMIN_USERS_BULK_MAX_CREDIT_ADD,
  ADMIN_USERS_BULK_MAX_CREDIT_TOTAL,
  type AdminUsersBulkAction,
  type AdminUsersBulkActionType,
  type AdminUsersBulkDetectionGrade,
  type AdminUsersBulkEmailDomains,
  type AdminUsersBulkResult,
  type AdminUsersBulkPreview,
  type AdminUsersBulkTarget,
} from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import { getErrorMessage } from '@client/app/utils/error';
import { ActionDialog } from '../../shared/ActionDialog';
import { CreditGrantNotice } from '../../shared/CreditGrantNotice';
import { ADMIN_REASON_PRESETS, type AdminReasonDraft } from '../../shared/adminReason';
import { SegmentedControl } from '../../shared/SegmentedControl';
import { useMissingAdminPermission } from '../../shared/MissingPermission';
import { useUsersBulkResult } from './useUsersBulkResult';
import { APPROVAL_SUBMITTED_MESSAGE, isApprovalPending } from '@client/app/hooks/data/adminApprovals';
import { useAdminUsersBulkExecute, useAdminUsersBulkPreview } from './useAdminUsersBulk';
import { randomUuid } from '@bike4mind/common';

type CreditMode = 'set' | 'add' | 'subtract';

// Domains named in an informational line before it falls back to "and N more". Never applied to the
// domains a batch would block: the admin confirms every one of those.
const DOMAINS_SHOWN = 5;

type BulkActionCopy = {
  /** Button and dialog title. */
  label: string;
  confirmLabel: (count: string) => string;
  description: string;
  /** Past tense for the result toast: "Suspended 12 users". */
  done: string;
  tone: 'neutral' | 'danger';
  reasonPresets: readonly string[];
};

/** Bar order; Contain stays last because it bundles the three most destructive writes. */
export const USERS_BULK_ACTIONS: readonly AdminUsersBulkActionType[] = [
  'suspend',
  'restrict',
  'adjustCredits',
  'revokeApiKeys',
  'addTag',
  'contain',
];

export const USERS_BULK_ACTION_COPY: Record<AdminUsersBulkActionType, BulkActionCopy> = {
  suspend: {
    label: 'Suspend',
    confirmLabel: count => `Suspend ${count}`,
    description:
      'Blocks sign-in and API access, closes open connections, revokes their API keys and cancels Stripe subscriptions of theirs and of organizations they own. Credits are kept.',
    done: 'Suspended',
    tone: 'danger',
    reasonPresets: ADMIN_REASON_PRESETS.bulkUserAction,
  },
  restrict: {
    label: 'Restrict',
    confirmLabel: count => `Restrict ${count}`,
    description:
      'Turns off AI features and outbound actions such as email, invites and publishing. They can still sign in and reach their data.',
    done: 'Restricted',
    tone: 'neutral',
    reasonPresets: ADMIN_REASON_PRESETS.bulkUserAction,
  },
  adjustCredits: {
    label: 'Adjust credits',
    confirmLabel: count => `Adjust credits for ${count}`,
    description:
      'Adds, removes or sets their credit balance. Removing stops at 0. Every change is written to the credit ledger.',
    done: 'Adjusted credits for',
    tone: 'neutral',
    reasonPresets: ADMIN_REASON_PRESETS.creditAdjustment,
  },
  revokeApiKeys: {
    label: 'Revoke API keys',
    confirmLabel: count => `Revoke keys for ${count}`,
    description:
      'Disables every active API key they own and closes open connections. Keys made later are not affected.',
    done: 'Revoked API keys for',
    tone: 'danger',
    reasonPresets: ADMIN_REASON_PRESETS.bulkUserAction,
  },
  addTag: {
    label: 'Add tag',
    confirmLabel: count => `Tag ${count}`,
    description: 'Adds the tag to users who do not have it yet.',
    done: 'Tagged',
    tone: 'neutral',
    reasonPresets: ADMIN_REASON_PRESETS.bulkUserAction,
  },
  contain: {
    label: 'Contain',
    confirmLabel: count => `Contain ${count}`,
    description:
      'Suspends them, cancels their Stripe subscriptions, removes any positive credit balance and revokes their API keys, together for each user. A negative balance (credits owed) is kept as it is.',
    done: 'Contained',
    tone: 'danger',
    reasonPresets: ADMIN_REASON_PRESETS.bulkAbuseResponse,
  },
};

const PREVIEW_DEBOUNCE_MS = 300;

const ZERO_CREDITS_REQUIREMENT = { allOf: ADMIN_USERS_BULK_ACTION_PERMISSIONS.contain };

// Suspend's description with "Credits are kept." swapped for what a ticked "Also set credits to 0" does.
const SUSPEND_ZERO_CREDITS_DESCRIPTION =
  'Blocks sign-in and API access, closes open connections, revokes their API keys and cancels Stripe subscriptions of theirs and of organizations they own. A positive credit balance is set to 0.';

const plural = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'user' : 'users'}`;

function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/** The action the inputs describe, or `null` while they are incomplete. */
function buildAction(
  type: AdminUsersBulkActionType,
  creditMode: CreditMode,
  amount: string,
  tag: string,
  blockEmailDomains: boolean
): AdminUsersBulkAction | null {
  if (type === 'adjustCredits') {
    const value = Number(amount);
    if (amount.trim() === '' || !Number.isInteger(value) || value < 0 || value > ADMIN_USERS_BULK_MAX_CREDIT_ADD)
      return null;
    return { type, mode: creditMode, amount: value };
  }
  if (type === 'addTag') {
    const trimmed = tag.trim();
    return trimmed ? { type, tag: trimmed } : null;
  }
  if (type === 'contain' && blockEmailDomains) return { type, blockEmailDomains: true };
  return { type };
}

function domainList(domains: readonly string[]): string {
  const shown = domains.slice(0, DOMAINS_SHOWN).join(', ');
  return domains.length > DOMAINS_SHOWN ? `${shown} and ${domains.length - DOMAINS_SHOWN} more` : shown;
}

function emailDomainLines({ toBlock, alreadyBlocked, notOwned }: AdminUsersBulkEmailDomains): string[] {
  return [
    toBlock.length > 0
      ? `New signups blocked from ${toBlock.length.toLocaleString()} email domain${toBlock.length === 1 ? '' : 's'}: ${toBlock.join(', ')}.`
      : 'No new email domains to block.',
    alreadyBlocked.length > 0 ? `Already blocked: ${domainList(alreadyBlocked)}.` : null,
    notOwned.length > 0 ? `Skipped as public mail domains: ${domainList(notOwned)}.` : null,
  ].filter((line): line is string => line !== null);
}

function DryRunSummary({ preview, type }: { preview: AdminUsersBulkPreview; type: AdminUsersBulkActionType }) {
  const excluded = preview.excluded.self + preview.excluded.admins;
  const lines = [
    `${plural(preview.eligible - preview.alreadyApplied)} will change${preview.alreadyApplied > 0 ? `; ${preview.alreadyApplied.toLocaleString()} already match and are skipped` : ''}.`,
    excluded > 0 ? `${plural(excluded)} excluded (you and other admins).` : null,
    (type === 'revokeApiKeys' || type === 'contain' || type === 'suspend') && preview.apiKeysToRevoke > 0
      ? `${preview.apiKeysToRevoke.toLocaleString()} active API keys disabled.`
      : null,
    preview.creditsDelta !== 0
      ? `${Math.abs(preview.creditsDelta).toLocaleString()} credits ${preview.creditsDelta > 0 ? 'removed' : 'added'} in total.`
      : null,
    ...(preview.emailDomains ? emailDomainLines(preview.emailDomains) : []),
  ].filter((line): line is string => line !== null);
  return (
    <Stack gap={0.5} data-testid="admin-users-bulk-dry-run">
      {lines.map(line => (
        <Typography key={line} level="body-sm" sx={{ color: 'admin.inkSecondary' }}>
          {line}
        </Typography>
      ))}
      {preview.sample.length > 0 && (
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
          Including {preview.sample.map(user => user.email ?? user.name ?? user.id).join(', ')}
          {preview.eligible > preview.sample.length ? ' and others' : ''}.
        </Typography>
      )}
    </Stack>
  );
}

/**
 * What a confirmed bulk write did: `pending` when it went to a second admin for approval instead.
 * `detectionGrade` is the server's report on the detections the request graded, when it ran.
 */
export type UsersBulkActionOutcome = {
  reason: string;
  pending: boolean;
  detectionGrade?: AdminUsersBulkResult['detectionGrade'];
};

/**
 * One audited bulk write over the selected users. The dry run re-runs as the inputs change; the
 * confirmed `eligible` count travels to execute, which refuses with 409 if the cohort moved.
 */
export function UsersBulkActionDialog({
  type,
  target,
  onClose,
  onDone,
  initialBlockDomains = false,
  initialReason,
  initialSetCreditsToZero,
  detectionGrade,
}: {
  type: AdminUsersBulkActionType;
  target: AdminUsersBulkTarget;
  onClose: () => void;
  onDone: (outcome: UsersBulkActionOutcome) => void;
  initialBlockDomains?: boolean;
  initialReason?: AdminReasonDraft;
  /**
   * Offers "Also set credits to 0" on a suspend, ticked or not; left out, a suspend keeps credits as it
   * always has. Ticked, the batch runs as contain (suspend plus removing any positive balance), so its
   * dry run counts the credits removed and its undo restores them.
   */
  initialSetCreditsToZero?: boolean;
  /** Detections the batch grades confirmed_abuse once it runs (suspend and contain only); its undo removes the grades. */
  detectionGrade?: AdminUsersBulkDetectionGrade;
}) {
  const copy = USERS_BULK_ACTION_COPY[type];
  const [creditMode, setCreditMode] = useState<CreditMode>('set');
  const [amount, setAmount] = useState(type === 'adjustCredits' ? '0' : '');
  const [tag, setTag] = useState('');
  const [blockDomains, setBlockDomains] = useState(initialBlockDomains);
  const [zeroCredits, setZeroCredits] = useState(initialSetCreditsToZero ?? false);
  const zeroCreditsMissing = useMissingAdminPermission(ZERO_CREDITS_REQUIREMENT);
  const offersZeroCredits = type === 'suspend' && initialSetCreditsToZero !== undefined;
  const actionType: AdminUsersBulkActionType =
    offersZeroCredits && zeroCredits && !zeroCreditsMissing ? 'contain' : type;
  // One key per dialog: a double submit or a retried request replays instead of acting twice.
  const [idempotencyKey] = useState(() => randomUuid());
  const showBulkResult = useUsersBulkResult();

  const action = useMemo(
    () => buildAction(actionType, creditMode, amount, tag, blockDomains),
    [actionType, creditMode, amount, tag, blockDomains]
  );
  const debouncedAction = useDebounced(action, PREVIEW_DEBOUNCE_MS);
  const previewRequest = useMemo(
    () => (debouncedAction ? { target, action: debouncedAction } : null),
    [target, debouncedAction]
  );
  const preview = useAdminUsersBulkPreview(previewRequest);
  const execute = useAdminUsersBulkExecute();

  // Stale while the debounced inputs catch up, so a count is never confirmed for other inputs.
  const current = debouncedAction === action ? preview.data : undefined;
  const blockedReason = !action
    ? type === 'addTag'
      ? 'Enter a tag.'
      : `Enter a whole number from 0 to ${ADMIN_USERS_BULK_MAX_CREDIT_ADD.toLocaleString()}.`
    : preview.isError
      ? 'The dry run failed. Close and try again.'
      : !current
        ? 'Counting the users this changes\u2026'
        : current.overCap
          ? `This matches ${current.eligible.toLocaleString()} users. Narrow the filters to ${ADMIN_USERS_BULK_MAX.toLocaleString()} or fewer.`
          : current.creditsOverCap
            ? `This batch would add more than ${ADMIN_USERS_BULK_MAX_CREDIT_TOTAL.toLocaleString()} credits in total. Lower the amount or select fewer users.`
            : current.eligible === 0
              ? 'None of the selected users can be changed.'
              : null;

  const eligible = current?.eligible ?? 0;

  const onConfirm = async (reason: string) => {
    if (!action || !current) return;
    try {
      const result = await execute.mutateAsync({
        target,
        action,
        reason,
        idempotencyKey,
        expectedCount: eligible,
        cohortHash: current.cohortHash,
        ...(detectionGrade ? { detectionGrade } : {}),
      });
      const pending = isApprovalPending(result);
      onDone(pending ? { reason, pending } : { reason, pending, detectionGrade: result.detectionGrade });
      onClose();
      if (pending) {
        toast.info(
          `${APPROVAL_SUBMITTED_MESSAGE} No users were changed yet.${detectionGrade ? ' The detections are graded confirmed abuse when it is approved.' : ''}`
        );
        return;
      }
      showBulkResult(result, copy.done);
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === 409) {
        toast.error('The matching users changed. Check the new count and confirm again.');
        await preview.refetch();
        return;
      }
      toast.error(`${copy.label} failed: ${getErrorMessage(error)}`);
    }
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={`${copy.label} ${current ? plural(eligible) : 'users'}`}
      description={actionType !== type ? SUSPEND_ZERO_CREDITS_DESCRIPTION : copy.description}
      reasonPresets={copy.reasonPresets}
      initialReason={initialReason}
      confirmLabel={copy.confirmLabel(current ? plural(eligible) : 'users')}
      onConfirm={onConfirm}
      tone={copy.tone}
      blockedReason={blockedReason}
      pending={execute.isPending}
      data-testid={`admin-users-bulk-${type}`}
    >
      <Stack gap={1.5}>
        {type === 'adjustCredits' && (
          <Stack direction="row" alignItems="flex-end" gap={1.5} flexWrap="wrap">
            <SegmentedControl
              aria-label="Credit change"
              data-testid="admin-users-bulk-credit-mode"
              value={creditMode}
              options={[
                { value: 'set', label: 'Set to' },
                { value: 'add', label: 'Add' },
                { value: 'subtract', label: 'Remove' },
              ]}
              onChange={setCreditMode}
            />
            <FormControl sx={{ flex: '1 1 8rem' }}>
              <FormLabel>Credits</FormLabel>
              <Input
                value={amount}
                onChange={event => setAmount(event.target.value)}
                slotProps={{ input: { inputMode: 'numeric', 'data-testid': 'admin-users-bulk-credit-amount' } }}
              />
            </FormControl>
          </Stack>
        )}
        {type === 'addTag' && (
          <FormControl>
            <FormLabel>Tag</FormLabel>
            <Input
              value={tag}
              onChange={event => setTag(event.target.value)}
              slotProps={{ input: { maxLength: 64, 'data-testid': 'admin-users-bulk-tag-input' } }}
            />
          </FormControl>
        )}
        {type === 'contain' && (
          <Checkbox
            checked={blockDomains}
            onChange={event => setBlockDomains(event.target.checked)}
            label="Also block their email domains for new signups"
            slotProps={{ input: { 'data-testid': 'admin-users-bulk-block-domains-checkbox' } }}
          />
        )}
        {offersZeroCredits && (
          <Stack gap={0.25}>
            <Checkbox
              checked={zeroCredits && !zeroCreditsMissing}
              disabled={!!zeroCreditsMissing}
              onChange={event => setZeroCredits(event.target.checked)}
              label="Also set credits to 0"
              slotProps={{ input: { 'data-testid': 'admin-users-bulk-zero-credits-checkbox' } }}
            />
            {zeroCreditsMissing && (
              <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
                {zeroCreditsMissing}
              </Typography>
            )}
          </Stack>
        )}
        {current && type === 'adjustCredits' && (
          // A batch cannot ask for approval or the typed phrase: a user it would take past the admin's
          // immediate limit is refused on its own row by the server (tierCap.ts usersBulkCreditGrantCap).
          <CreditGrantNotice credits={current.creditsGranted} data-testid="admin-users-bulk-grant-value" />
        )}
        {current ? (
          <DryRunSummary preview={current} type={actionType} />
        ) : action && !preview.isError ? (
          <Skeleton variant="text" level="body-sm" sx={{ width: '60%' }} />
        ) : null}
        {(type === 'contain' || type === 'suspend') && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            You can undo this for 30 seconds afterwards
            {blockDomains ? ', which also unblocks the domains it added' : ''}. Sessions that were ended stay ended, and
            live Stripe subscriptions, including those of organizations they own, are canceled with no refund and stay
            canceled.
          </Typography>
        )}
      </Stack>
    </ActionDialog>
  );
}
