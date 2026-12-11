import {
  ApiKeyScope,
  ConflictError,
  CreditHolderType,
  assertCanActOnAdminTarget,
  grantPackageRefusalMessage,
  grantPackageUserTags,
  resolveUserStorageLimit,
  sanitizeLandingPath,
} from '@bike4mind/common';
import { creditService, referService } from '@bike4mind/services';
import {
  User,
  creditTransactionRepository,
  grantPackageRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import {
  auditBalanceCapRefusal,
  isSelfOrImpersonator,
  parseAdminActionReason,
  recordAdminActionFromRequest,
} from '@bike4mind/server-utils/utils/adminAudit';
import { NotFoundError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { assertCanSeedAccount } from '@server/admin/assertCanSeedAccount';
import { creditGrantNeedsApproval } from '@server/admin/creditGrants/gate';
import { isHeldSelfGrant } from '@server/admin/creditGrants/selfGrant';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { z } from 'zod';

const applySchema = z
  .object({
    userId: z.string().min(1),
    grantPackageId: z.string().min(1),
    reason: z.unknown(),
  })
  .strict();

const handler = adminApi({
  adminPermissions: { POST: 'settings:manage' },
  fullAdminMethods: ['POST'],
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(
  asyncHandler(async (req, res) => {
    const { userId, grantPackageId, reason: rawReason } = parseOrBadRequest(applySchema, req.body);
    const reason = parseAdminActionReason(rawReason);
    const pkg = await referService.requireActiveGrantPackage(grantPackageId, grantPackageRepository);
    const packageTags = grantPackageUserTags(pkg);
    await assertCanSeedAccount(req, { credits: pkg.credits, tags: packageTags });
    const target = await userRepository.findById(userId);
    if (!target) throw new NotFoundError('User not found');
    assertCanActOnAdminTarget(req.user, target, 'apply a package to');

    // A held grant cannot be approved later: the approval executor does not replay the redemption.
    const gate = await creditGrantNeedsApproval(pkg.credits, req.user.id, {
      heldSelfGrant: isHeldSelfGrant(req.user, isSelfOrImpersonator(req.user, target.id)),
    });
    if (gate.policy) {
      throw new ConflictError(
        'These credits need approval. Use the standard credit grant flow for this user instead of applying the package.'
      );
    }

    try {
      const result = await withTransaction(async () => {
        const reservation = await grantPackageRepository.reserveRedemption(pkg.id, target.id);
        if (reservation.outcome === 'refused') throw new ConflictError(grantPackageRefusalMessage(reservation.reason));
        // A repeat is reported as `already`, so granting here would pay the package twice.
        if (reservation.outcome === 'already') throw new ConflictError('This user has already redeemed this package');

        await userRepository.addTagsToUser(target.id, packageTags);
        const landing = sanitizeLandingPath(pkg.landingPath);
        if (landing)
          await User.updateOne(
            { _id: target.id, firstLandingPath: null },
            { $set: { firstLandingPath: landing } },
            { runValidators: true }
          );

        const currentStorageMb = resolveUserStorageLimit(target).limitMb;
        const storageLimitMb =
          pkg.storageMb != null && pkg.storageMb > currentStorageMb ? pkg.storageMb : currentStorageMb;
        if (storageLimitMb !== currentStorageMb)
          await User.updateOne(
            { _id: target.id },
            { $set: { storageLimitOverride: storageLimitMb, storageLimit: storageLimitMb } },
            { runValidators: true }
          );

        let creditTransactionId: string | undefined;
        if (pkg.credits > 0) {
          ({ creditTransactionId } = await creditService.addCreditsWithLedgerRow(
            {
              ownerId: target.id,
              ownerType: CreditHolderType.User,
              credits: pkg.credits,
              type: 'generic_add',
              reason: 'admin_adjustment',
              description: `Grant package: ${pkg.name}`,
              metadata: { actorId: req.user.id, grantPackageId: pkg.id, note: reason },
            },
            {
              db: { creditTransactions: creditTransactionRepository },
              creditHolderMethods: userRepository,
              balanceCap: 'enforce',
              onBalanceCapExceeded: 'refuse',
            }
          ));
        }

        await recordAdminActionFromRequest(req, {
          action: 'user.grant_package.applied',
          target: { kind: 'user', id: target.id, displayName: target.email ?? target.username },
          summary: `applied grant package ${pkg.name}`,
          reason,
          details: {
            grantPackageId: pkg.id,
            credits: pkg.credits,
            tags: packageTags,
            entitlements: pkg.entitlements ?? [],
            storageLimitMb,
          },
          related: creditTransactionId ? { creditTransactionId } : undefined,
        });
        return { credits: pkg.credits, tags: packageTags, storageLimitMb };
      });
      res.status(200).json({ applied: true, ...result });
    } catch (error) {
      await auditBalanceCapRefusal(req, error, 'user.grant_package.applied', { targetUserId: target.id });
      throw error;
    } finally {
      await gate.release();
    }
  })
);

export const config = { api: { externalResolver: true } };

export default handler;
