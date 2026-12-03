import { z } from 'zod';
import {
  AdminActionReasonSchema,
  shadowDetectionBulkVerdictRequestSchema,
  type AdminPermissionId,
} from '@bike4mind/common';
import { AdminUsersFilterSchema } from './adminUsersFilter';

/**
 * Contract for the users-list bulk actions, shared by the client and
 * `pages/api/admin/users/bulk/*`. Pure and React-free: the server imports it.
 */

/** Hard ceiling on users touched by one batch; a larger cohort is refused, not truncated. */
export const ADMIN_USERS_BULK_MAX = 500;
export const ADMIN_USERS_BULK_UNDO_WINDOW_MS = 30_000;
/** Per-user ceiling for an "add credits" batch, so one click cannot mint unbounded credits. */
export const ADMIN_USERS_BULK_MAX_CREDIT_ADD = 100_000;
/** Ceiling on the net credits one batch may add across all its users; a larger batch is refused. */
export const ADMIN_USERS_BULK_MAX_CREDIT_TOTAL = 1_000_000;

// Lowercase only: an uppercase hex id would slip past string comparisons against stored ids.
const UserIdSchema = z.string().regex(/^[a-f0-9]{24}$/, 'Not a valid user id');

export const AdminUsersBulkTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ids'), userIds: z.array(UserIdSchema).min(1).max(ADMIN_USERS_BULK_MAX) }),
  z.object({ kind: z.literal('filter'), filter: AdminUsersFilterSchema }),
]);
export type AdminUsersBulkTarget = z.infer<typeof AdminUsersBulkTargetSchema>;

export const ADMIN_USERS_CREDIT_MODES = ['add', 'subtract', 'set'] as const;

export const AdminUsersBulkActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('suspend') }),
  z.object({ type: z.literal('restrict') }),
  z.object({
    type: z.literal('adjustCredits'),
    mode: z.enum(ADMIN_USERS_CREDIT_MODES),
    amount: z.number().int().min(0).max(ADMIN_USERS_BULK_MAX_CREDIT_ADD),
  }),
  z.object({ type: z.literal('revokeApiKeys') }),
  z.object({ type: z.literal('addTag'), tag: z.string().trim().min(1).max(64) }),
  /**
   * Suspend + remove any positive balance + revoke API keys, as one transaction per user. A negative
   * balance is debt the account still owes and is kept, never written off. `blockEmailDomains`
   * also adds the users' owned email domains to blockedEmailDomains first, so no new account can sign up on them.
   */
  z.object({ type: z.literal('contain'), blockEmailDomains: z.boolean().optional() }),
]);
export type AdminUsersBulkAction = z.infer<typeof AdminUsersBulkActionSchema>;
export type AdminUsersBulkActionType = AdminUsersBulkAction['type'];

/**
 * Every permission each action needs; mirrors the single-user routes (tags need settings:manage).
 * Contain suspends and zeroes the balance; its key revocation is part of the suspension, as for a ban.
 */
export const ADMIN_USERS_BULK_ACTION_PERMISSIONS: Readonly<
  Record<AdminUsersBulkActionType, readonly AdminPermissionId[]>
> = {
  suspend: ['users:moderate'],
  restrict: ['users:moderate'],
  adjustCredits: ['credits:adjust'],
  revokeApiKeys: ['keys:revoke'],
  addTag: ['settings:manage'],
  contain: ['users:moderate', 'credits:adjust'],
};

export const adminUsersBulkActionPermissions = (action: AdminUsersBulkAction): readonly AdminPermissionId[] =>
  ADMIN_USERS_BULK_ACTION_PERMISSIONS[action.type];

/** The bulk routes admit any of the action permissions; each request is then checked against its own action. */
export const ADMIN_USERS_BULK_ROUTE_PERMISSIONS = [
  ...new Set(Object.values(ADMIN_USERS_BULK_ACTION_PERMISSIONS).flat()),
] as AdminPermissionId[];

export const AdminUsersBulkPreviewRequestSchema = z.object({
  target: AdminUsersBulkTargetSchema,
  action: AdminUsersBulkActionSchema,
});
export type AdminUsersBulkPreviewRequest = z.infer<typeof AdminUsersBulkPreviewRequestSchema>;

/** Actions that confirm abuse on the accounts, so a batch of them may grade detections confirmed_abuse. */
export const gradesDetections = (action: AdminUsersBulkAction): boolean =>
  action.type === 'suspend' || action.type === 'contain';

/** True when the action includes Contain's email-domain step. */
export const blocksEmailDomains = (action: AdminUsersBulkAction): boolean =>
  action.type === 'contain' && action.blockEmailDomains === true;

/** The users' distinct email domains, grouped by what Contain's domain step does with them. */
export type AdminUsersBulkEmailDomains = {
  /** Would be added to blockedEmailDomains. */
  toBlock: string[];
  /** Already blocked, by themselves or through a parent domain. */
  alreadyBlocked: string[];
  /** Never blocked: public mailbox providers (gmail.com) and public suffixes. */
  notOwned: string[];
};

export type AdminUsersBulkPreview = {
  /** Users the target resolves to, before exclusions. */
  matched: number;
  /** Users the batch would act on. */
  eligible: number;
  /** Never acted on: the calling admin and other admins. */
  excluded: { self: number; admins: number };
  /** Eligible users already in the requested state; they are skipped, not re-written. */
  alreadyApplied: number;
  /** True when `eligible` exceeds ADMIN_USERS_BULK_MAX; execute refuses such a batch. */
  overCap: boolean;
  /** Active keys the batch would disable (revokeApiKeys, contain). */
  apiKeysToRevoke: number;
  /** Net credits the batch would remove (positive) or add (negative). */
  creditsDelta: number;
  /** Credits added to the users it raises, not offset by removals elsewhere; the dialog's dollar figure. */
  creditsGranted: number;
  /** True when the batch would add more than ADMIN_USERS_BULK_MAX_CREDIT_TOTAL net; execute refuses it. */
  creditsOverCap: boolean;
  /** sha256 of the sorted eligible ids; execute must echo it, so it acts on exactly these users. */
  cohortHash: string;
  /** Contain's domain step; null when the action does not block domains. */
  emailDomains: AdminUsersBulkEmailDomains | null;
  sample: { id: string; name: string | null; email: string | null }[];
};

/**
 * Detections to grade confirmed_abuse as part of a suspend or contain batch (a detection case brief's
 * action), with the batch's own reason. Riding in the request, it reaches an approval's params, so an
 * approved batch grades when it runs and a rejected one grades nothing; the batch's undo removes the grades.
 */
export const AdminUsersBulkDetectionGradeSchema = z.object({
  items: shadowDetectionBulkVerdictRequestSchema.shape.items,
});
export type AdminUsersBulkDetectionGrade = z.infer<typeof AdminUsersBulkDetectionGradeSchema>;

export const AdminUsersBulkExecuteRequestSchema = AdminUsersBulkPreviewRequestSchema.extend({
  /** Same rule as every reason-required admin write (composed client-side with composeAdminReason). */
  reason: AdminActionReasonSchema,
  /** Client-generated; a replay with the same key returns the first result instead of acting again. */
  idempotencyKey: z.string().uuid(),
  /** The `eligible` count the admin confirmed; a different count at execute time is a 409. */
  expectedCount: z.number().int().min(1).max(ADMIN_USERS_BULK_MAX),
  /** The preview's `cohortHash`; a different set of eligible users at execute time is a 409. */
  cohortHash: z.string().regex(/^[a-f0-9]{64}$/, 'Not a valid cohort hash'),
  detectionGrade: AdminUsersBulkDetectionGradeSchema.optional(),
}).refine(request => !request.detectionGrade || gradesDetections(request.action), {
  message: 'Only a suspend or contain action can grade detections',
  path: ['detectionGrade'],
});
export type AdminUsersBulkExecuteRequest = z.infer<typeof AdminUsersBulkExecuteRequestSchema>;

export const AdminUsersBulkResultSchema = z.object({
  batchId: z.string(),
  applied: z.number(),
  /** Accounts whose database transaction committed; older cached results may omit this receipt. */
  committedUserIds: z.array(z.string()).optional(),
  skipped: z.number(),
  failed: z.array(z.object({ userId: z.string(), error: z.string() })),
  partial: z.boolean(),
  remaining: z.number(),
  undoExpiresAt: z.string(),
  blockedDomains: z.array(z.string()),
  canceledSubscriptions: z.number(),
  subscriptionCancelFailures: z.array(z.object({ userId: z.string(), error: z.string() })),
  /**
   * The request's detectionGrade, run after the users committed: `graded` counts records graded or
   * already confirmed, `notGraded` those changed since selected, gone or errored. `failed` when the
   * grading step itself threw; the accounts are changed either way.
   */
  detectionGrade: z.object({ graded: z.number(), notGraded: z.number(), failed: z.boolean().optional() }).optional(),
});
export type AdminUsersBulkResult = z.infer<typeof AdminUsersBulkResultSchema>;

export const AdminUsersBulkUndoRequestSchema = z.object({ batchId: z.string().uuid() });

export type AdminUsersBulkUndoResult = {
  restored: number;
  failed: { userId: string; error: string }[];
  unblockedDomains: string[];
  /** Domains still blocked because removing them failed; a retried undo tries again. */
  stillBlockedDomains: string[];
  /** True when the undo stopped at its time budget; `remaining` users were not attempted. */
  partial: boolean;
  remaining: number;
  /** Stripe subscription ids the batch canceled. Undo lifts the ban but cannot reinstate these. */
  subscriptionsNotRestored: string[];
  /** Detections whose confirmed_abuse grade from this batch was removed. */
  detectionGradesReverted?: number;
};
