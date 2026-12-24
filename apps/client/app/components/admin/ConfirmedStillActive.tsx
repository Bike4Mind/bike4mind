import React from 'react';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import { Alert, Box, Button, Link, Stack, Typography } from '@mui/joy';
import { confirmedStillActiveText, hasAdminPermission, type ShadowDetector } from '@bike4mind/common';
import { ADMIN_USERS_BULK_MAX } from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import { useUser } from '@client/app/contexts/UserContext';
import {
  useConfirmedStillActive,
  useKeepDetectionAccountActive,
  type ConfirmedStillActiveResponse,
} from '@client/app/hooks/data/shadowDetections';
import { getErrorMessage } from '@client/app/utils/error';
import { toast } from 'sonner';
import type { BulkSuspendPlan } from './DetectionBulkSuspend';
import { ADMIN_REASON_PRESETS, ActionDialog } from './shared';
import { suspendPrefill } from './shadowDetectorLabels';

/**
 * Accounts still active although a detection naming them is graded confirmed abuse: the page notice that
 * opens the bulk suspend for them, and the "Keep active" control that settles one without suspending it.
 */

/** One batch of the still-active accounts; past the bulk limit, the next batch follows the recount. */
export const stillActiveSuspendPlan = (stillActive: ConfirmedStillActiveResponse): BulkSuspendPlan => {
  const userIds = stillActive.userIds.slice(0, ADMIN_USERS_BULK_MAX);
  const batch = new Set(userIds);
  const detectors: ShadowDetector[] = stillActive.cases
    .filter(entry => entry.userIds.some(userId => batch.has(userId)))
    .map(entry => entry.detector);
  return { userIds, detectionGrade: { items: [] }, prefill: suspendPrefill(detectors), blockedReason: null };
};

export const ConfirmedStillActiveAlert: React.FC<{ onReview: (plan: BulkSuspendPlan) => void }> = ({ onReview }) => {
  const { currentUser } = useUser();
  const stillActive = useConfirmedStillActive();
  if (stillActive.isError) {
    return (
      <Alert
        role="status"
        color="warning"
        variant="soft"
        startDecorator={<WarningAmberIcon />}
        data-testid="shadow-detection-still-active-error"
      >
        <Typography level="body-sm" sx={{ color: 'inherit' }}>
          Could not check for accounts still active.{' '}
          <Link
            component="button"
            type="button"
            level="body-sm"
            // The admin skin's link color is too faint on the dark warning surface; && outranks it.
            sx={{ '&&': { color: 'inherit', textDecoration: 'underline' } }}
            onClick={() => void stillActive.refetch()}
            data-testid="shadow-detection-still-active-retry-btn"
          >
            Retry
          </Link>
        </Typography>
      </Alert>
    );
  }
  const { data } = stillActive;
  if (!data || data.userIds.length === 0) return null;
  return (
    <Alert
      role="status"
      color="warning"
      variant="soft"
      startDecorator={<WarningAmberIcon />}
      data-testid="shadow-detection-still-active-alert"
    >
      <Stack direction="row" flexWrap="wrap" alignItems="center" gap={1.5} sx={{ flex: 1, minWidth: 0 }}>
        <Box sx={{ flex: '1 1 16rem', minWidth: 0 }}>
          <Typography level="title-sm" sx={{ color: 'inherit' }}>
            {confirmedStillActiveText(data.userIds.length)}
          </Typography>
          <Typography level="body-sm" sx={{ color: 'inherit' }}>
            Grading a case does not suspend its accounts.
          </Typography>
        </Box>
        {hasAdminPermission(currentUser, 'users:moderate') && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={() => onReview(stillActiveSuspendPlan(data))}
            data-testid="shadow-detection-still-active-review-btn"
          >
            Review and suspend
          </Button>
        )}
      </Stack>
    </Alert>
  );
};

/** What the evidence dialog needs to offer "Keep active" on a confirmed detection's accounts. */
export type KeepActiveContext = {
  /** Detection id to its accounts that are still active. */
  activeByCase: ReadonlyMap<string, ReadonlySet<string>>;
  /** Account id to the admin who kept it active. */
  kept: ReadonlyMap<string, string | null>;
  canChange: boolean;
  onKeep: (userId: string) => void;
};

/** "Keep active" on a still-active account of a confirmed detection, or who kept it with an Undo. */
export const KeepActiveControl: React.FC<{ detectionId: string; userId: string; context: KeepActiveContext }> = ({
  detectionId,
  userId,
  context,
}) => {
  const undo = useKeepDetectionAccountActive();
  if (context.kept.has(userId)) {
    return (
      <Typography
        level="body-xs"
        sx={{ color: 'admin.inkMuted' }}
        data-testid={`shadow-detection-kept-active-${userId}`}
      >
        Kept active by {context.kept.get(userId) ?? 'a former admin'}{' '}
        {context.canChange && (
          <Link
            component="button"
            type="button"
            level="body-xs"
            disabled={undo.isPending}
            aria-label={`Undo keeping account ${userId} active`}
            onClick={() =>
              undo.mutate(
                { action: 'undo', userId },
                { onError: error => toast.error(`Could not undo: ${getErrorMessage(error)}`) }
              )
            }
            data-testid={`shadow-detection-keep-active-undo-btn-${userId}`}
          >
            Undo
          </Link>
        )}
      </Typography>
    );
  }
  if (!context.canChange || !context.activeByCase.get(detectionId)?.has(userId)) return null;
  return (
    <Button
      size="sm"
      variant="plain"
      color="neutral"
      sx={{ px: 0.5, minHeight: '1.5rem' }}
      aria-label={`Keep account ${userId} active`}
      onClick={() => context.onKeep(userId)}
      data-testid={`shadow-detection-keep-active-btn-${userId}`}
    >
      Keep active
    </Button>
  );
};

/**
 * Takes the audited reason for keeping one account active. Rendered beside the evidence dialog, whose
 * form remounts whenever its reason is re-seeded.
 */
export const KeepActiveDialog: React.FC<{ userId: string; onClose: () => void }> = ({ userId, onClose }) => {
  const keep = useKeepDetectionAccountActive();
  return (
    <ActionDialog
      open
      onClose={() => {
        if (!keep.isPending) onClose();
      }}
      title="Keep account active"
      description="Leaves this account out of the still-active count, the sidebar badge and the daily digest, for every confirmed case that names it. The account itself does not change, and you can undo this."
      reasonPresets={ADMIN_REASON_PRESETS.detectionKeepActive}
      reasonPlaceholder="Why is this account fine? Recorded in the audit log."
      confirmLabel="Keep active"
      pending={keep.isPending}
      onConfirm={async reason => {
        try {
          await keep.mutateAsync({ action: 'keep', userId, reason });
          onClose();
        } catch (error) {
          toast.error(`Could not keep the account active: ${getErrorMessage(error)}`);
        }
      }}
      data-testid="shadow-detection-keep-active-dialog"
    >
      <Typography level="body-xs" fontFamily="code" sx={{ color: 'admin.inkMuted', overflowWrap: 'anywhere' }}>
        {userId}
      </Typography>
    </ActionDialog>
  );
};
