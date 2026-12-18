import {
  assertCanGrantAdminAccess,
  assertWithinCreditBalanceCap,
  CreditHolderType,
  ForbiddenError,
  isFullAdmin,
} from '@bike4mind/common';
import { isManagedTag } from '@client/lib/entitlements/managedUserTags';
import { requireAdminPermission } from '@server/middlewares/adminApi';
import { assertCanChangeLakeGateTags } from '@server/admin/lakeGateTags';

type SeedRequest = Parameters<typeof requireAdminPermission>[0];

/**
 * What a delegated admin may give an account it creates, so the create routes cannot grant more
 * than the dedicated actions would: the admin role follows assertCanGrantAdminAccess, credits need
 * credits:adjust, and managed role/product tags stay full-admin only, as in the tag editor
 * (`pages/api/admin/users/[userId]/tags.ts`), as are tags that gate a data lake. Storage limits are
 * not covered by this check. Seeded credits are unpaid, so a new account (balance 0) is refused
 * more than USER_CREDIT_BALANCE_CAP.
 */
export async function assertCanSeedAccount(
  req: SeedRequest,
  seed: { isAdmin?: boolean; credits?: number; tags?: readonly string[] }
): Promise<void> {
  if (seed.isAdmin) assertCanGrantAdminAccess(req.user, { isAdmin: true });
  if ((seed.credits ?? 0) > 0) requireAdminPermission(req, 'credits:adjust');
  assertWithinCreditBalanceCap({
    ownerType: CreditHolderType.User,
    ownerId: null,
    balance: 0,
    credits: seed.credits ?? 0,
  });
  if (!isFullAdmin(req.user) && seed.tags?.some(isManagedTag)) {
    throw new ForbiddenError('Only full administrators can assign managed tags');
  }
  await assertCanChangeLakeGateTags(req.user, seed.tags);
}
