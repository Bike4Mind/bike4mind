import React from 'react';
import { Button, Stack, Typography } from '@mui/joy';
import type { DetectionCaseAction, DetectionCaseBrief } from '@bike4mind/common';
import {
  ADMIN_USERS_BULK_ACTION_PERMISSIONS,
  type AdminUsersBulkActionType,
  type AdminUsersBulkDetectionGrade,
} from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import { AdminPermissionAction } from './shared/MissingPermission';
import type { AdminReasonDraft } from './shared/adminReason';
import { UsersBulkActionDialog, type UsersBulkActionOutcome } from './Users/List/UsersBulkActionDialog';

/**
 * Acting on a case brief's recommendation from the review dialog. It reuses the users bulk flow
 * (apps/client/app/components/admin/Users/List/UsersBulkActionDialog.tsx) for the dry run, the audit
 * reason, the approval gate and the undo window. The detections ride in the same request and are graded
 * by the server as part of the batch, so an approval that is rejected grades nothing and Undo removes the grades.
 */

export type CaseBriefAccountAction = Extract<DetectionCaseAction, { kind: 'suspend' | 'block_domain' }>;

// Blocking a domain runs Contain: the bulk action that also blocks the users' email domains, so the
// domain step shares its dry run and its undo. Contain also removes a positive balance, revokes API
// keys and cancels Stripe subscriptions.
const BULK_ACTION_TYPE: Record<CaseBriefAccountAction['kind'], AdminUsersBulkActionType> = {
  suspend: 'suspend',
  block_domain: 'contain',
};

/** The brief's account action, when it recommends confirming abuse and names accounts to act on. */
export const caseBriefAccountAction = (brief: DetectionCaseBrief): CaseBriefAccountAction | null => {
  const action = brief.recommendedAction;
  if (brief.recommendedVerdict !== 'confirmed_abuse' || action.kind === 'none') return null;
  return action.userIds.length > 0 ? action : null;
};

const accounts = (count: number) => `${count.toLocaleString()} account${count === 1 ? '' : 's'}`;

/** Shared with the Detections page's bulk suspend (DetectionBulkSuspend.tsx). */
export const confirmAndSuspendLabel = (accountCount: number): string =>
  `Confirm abuse and suspend ${accounts(accountCount)}`;

export const caseBriefActionLabel = (action: CaseBriefAccountAction): string =>
  action.kind === 'suspend'
    ? confirmAndSuspendLabel(action.userIds.length)
    : `Confirm abuse, block ${action.domain} and contain ${accounts(action.userIds.length)}`;

/** The button in the brief; the caller owns the dialog so a re-keyed review form cannot close it. */
export const CaseBriefActionButton: React.FC<{
  action: CaseBriefAccountAction;
  disabled: boolean;
  onOpen: () => void;
}> = ({ action, disabled, onOpen }) => (
  <Stack gap={0.5} sx={{ alignItems: 'flex-start' }}>
    <AdminPermissionAction requirement={{ allOf: ADMIN_USERS_BULK_ACTION_PERMISSIONS[BULK_ACTION_TYPE[action.kind]] }}>
      {missing => (
        <Button
          size="sm"
          color="danger"
          variant="solid"
          disabled={missing || disabled}
          onClick={onOpen}
          data-testid="detection-case-brief-action-btn"
        >
          {caseBriefActionLabel(action)}
        </Button>
      )}
    </AdminPermissionAction>
    <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
      Opens a dry run of the accounts it changes. Once the action runs (after approval, if it needs one), this detection
      is graded confirmed abuse; undoing the action removes that grade.
    </Typography>
  </Stack>
);

export const CaseBriefActionDialog: React.FC<{
  action: CaseBriefAccountAction;
  reason: AdminReasonDraft;
  detectionGrade?: AdminUsersBulkDetectionGrade;
  onClose: () => void;
  onConfirmed: (outcome: UsersBulkActionOutcome) => void;
}> = ({ action, reason, detectionGrade, onClose, onConfirmed }) => (
  <UsersBulkActionDialog
    detectionGrade={detectionGrade}
    type={BULK_ACTION_TYPE[action.kind]}
    target={{ kind: 'ids', userIds: [...action.userIds] }}
    initialBlockDomains={action.kind === 'block_domain'}
    initialReason={reason}
    onClose={onClose}
    onDone={onConfirmed}
  />
);
