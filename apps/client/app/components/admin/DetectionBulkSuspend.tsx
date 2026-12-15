import React from 'react';
import { Button } from '@mui/joy';
import { SHADOW_DETECTION_BULK_VERDICT_LIMIT, type ShadowDetector } from '@bike4mind/common';
import {
  ADMIN_USERS_BULK_ACTION_PERMISSIONS,
  ADMIN_USERS_BULK_MAX,
  type AdminUsersBulkDetectionGrade,
} from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import type { ShadowDetectionRow } from '@client/app/hooks/data/shadowDetections';
import { AdminPermissionAction } from './shared/MissingPermission';
import { confirmAndSuspendLabel } from './DetectionCaseBriefAction';
import { suspendPrefill, type SuspendPrefill } from './shadowDetectorLabels';
import { UsersBulkActionDialog, type UsersBulkActionOutcome } from './Users/List/UsersBulkActionDialog';

/**
 * Suspending the accounts of the selected detections in one batch from the Detections page's selection
 * bar. Like the case brief's action (DetectionCaseBriefAction.tsx) it runs through the users bulk flow
 * for the dry run, reason, approval gate and undo, with the detections graded confirmed abuse as part of
 * the batch.
 */

export type BulkSuspendPlan = {
  /** Every distinct account the selected detections name. */
  userIds: string[];
  /** The selected detections not already graded confirmed abuse. */
  detectionGrade: AdminUsersBulkDetectionGrade;
  prefill: SuspendPrefill;
  /** Why the batch cannot be opened, or null. */
  blockedReason: string | null;
};

export const bulkSuspendPlan = (rows: readonly ShadowDetectionRow[]): BulkSuspendPlan => {
  const userIds = [...new Set(rows.flatMap(row => row.userIds))];
  const items = rows
    .filter(row => row.verdict !== 'confirmed_abuse')
    .map(row => ({ id: row.id, expectedRevision: row.revision }));
  const detectors: ShadowDetector[] = rows.map(row => row.detector);
  return {
    userIds,
    detectionGrade: { items },
    prefill: suspendPrefill(detectors),
    blockedReason:
      userIds.length > ADMIN_USERS_BULK_MAX
        ? `Select up to ${ADMIN_USERS_BULK_MAX.toLocaleString()} accounts`
        : items.length > SHADOW_DETECTION_BULK_VERDICT_LIMIT
          ? `Select up to ${SHADOW_DETECTION_BULK_VERDICT_LIMIT.toLocaleString()} detections`
          : null,
  };
};

const SUSPEND_REQUIREMENT = { allOf: ADMIN_USERS_BULK_ACTION_PERMISSIONS.suspend };

export const DetectionBulkSuspendButton: React.FC<{ plan: BulkSuspendPlan; onOpen: () => void }> = ({
  plan,
  onOpen,
}) => {
  const label = confirmAndSuspendLabel(plan.userIds.length);
  return (
    <AdminPermissionAction requirement={SUSPEND_REQUIREMENT} blockedReason={plan.blockedReason}>
      {disabled => (
        <Button
          size="sm"
          color="danger"
          variant="solid"
          disabled={disabled || plan.userIds.length === 0}
          onClick={onOpen}
          aria-label={label}
          data-testid="shadow-detection-bulk-suspend-btn"
        >
          {label}
        </Button>
      )}
    </AdminPermissionAction>
  );
};

export const DetectionBulkSuspendDialog: React.FC<{
  plan: BulkSuspendPlan;
  onClose: () => void;
  onDone: (outcome: UsersBulkActionOutcome) => void;
}> = ({ plan, onClose, onDone }) => (
  <UsersBulkActionDialog
    type="suspend"
    target={{ kind: 'ids', userIds: plan.userIds }}
    initialReason={plan.prefill.reason ? { preset: null, note: plan.prefill.reason } : undefined}
    initialSetCreditsToZero={plan.prefill.setCreditsToZero}
    detectionGrade={plan.detectionGrade.items.length > 0 ? plan.detectionGrade : undefined}
    onClose={onClose}
    onDone={onDone}
  />
);

/** The page notice after a confirmed batch; null when there is nothing to add to the dialog's own toast. */
export const bulkSuspendNotice = (plan: BulkSuspendPlan, outcome: UsersBulkActionOutcome): string | null => {
  const asked = plan.detectionGrade.items.length;
  if (outcome.pending || asked === 0) return null;
  const notGraded = !outcome.detectionGrade || outcome.detectionGrade.failed ? asked : outcome.detectionGrade.notGraded;
  if (notGraded === 0) return null;
  return !outcome.detectionGrade
    ? 'No account was changed, so no detection was graded.'
    : `The accounts were suspended, but ${notGraded === 1 ? '1 detection was' : `${notGraded.toLocaleString()} detections were`} not graded confirmed abuse. Record their verdict from the list.`;
};
