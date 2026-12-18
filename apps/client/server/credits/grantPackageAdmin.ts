import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import {
  GRANT_PACKAGE_CAPS_CONFLICT_MESSAGE,
  GRANT_PACKAGE_INVITER_CAP_NEEDS_DAILY_CAP_MESSAGE,
  grantPackageCapsConflict,
  grantPackageInviterCapConflict,
} from '@bike4mind/common';
import { requireAdminPermission } from '@server/middlewares/adminApi';
import { z } from 'zod';

export function toBadRequest(error: unknown): never {
  if (error instanceof z.ZodError) {
    throw new BadRequestError(error.issues.map(e => `${e.path.join('.') || 'value'}: ${e.message}`).join('; '));
  }
  throw error;
}

/** Splits the audit reason off the body so the strict package schema never sees it. */
export function splitReason(body: unknown): { rawReason: unknown; fields: unknown } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { rawReason: undefined, fields: body };
  const { reason: rawReason, ...fields } = body as Record<string, unknown>;
  return { rawReason, fields };
}

/** Rejects a daily cap above the total cap (it could never bind). Pass the values as they will be stored. */
export function assertCapsConsistent(caps: { totalCap?: number | null; dailyCap?: number | null }): void {
  if (grantPackageCapsConflict(caps)) throw new BadRequestError(GRANT_PACKAGE_CAPS_CONFLICT_MESSAGE);
}

/** Rejects an assignable package with no daily cap: redemptions free pending slots, so only the package caps bound payout. */
export function assertInviterCapConsistent(pkg: {
  inviterDefaultPendingCap?: number | null;
  dailyCap?: number | null;
}): void {
  if (grantPackageInviterCapConflict(pkg)) throw new BadRequestError(GRANT_PACKAGE_INVITER_CAP_NEEDS_DAILY_CAP_MESSAGE);
}

const PAYOUT_FIELDS = ['credits', 'totalCap', 'dailyCap', 'inviterDefaultPendingCap'] as const;

/**
 * A `settings:manage` delegate may edit most of a package, but on one that inviters can send the credits
 * and caps are the payout bound, so changing them needs full admin or `credits:adjust`.
 */
export function assertCanEditAssignablePayout(
  req: Parameters<typeof requireAdminPermission>[0],
  before: { inviterDefaultPendingCap?: number | null } | null,
  after: { inviterDefaultPendingCap?: number | null },
  changedFields: readonly string[]
): void {
  const assignable = before?.inviterDefaultPendingCap != null || after.inviterDefaultPendingCap != null;
  if (assignable && changedFields.some(field => (PAYOUT_FIELDS as readonly string[]).includes(field))) {
    requireAdminPermission(req, 'credits:adjust');
  }
}
