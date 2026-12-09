import { ApiKeyScope, MAX_INVITER_PENDING_CAP } from '@bike4mind/common';
import { packageInviterAssignmentRepository, withTransaction } from '@bike4mind/database';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError, NotFoundError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { z } from 'zod';

const patchSchema = z
  .object({
    pendingCap: z.number().int().min(1).max(MAX_INVITER_PENDING_CAP).optional(),
    addressBudget: z.number().int().min(1).max(10_000).optional(),
    reason: z.unknown(),
  })
  .strict()
  .refine(body => body.pendingCap !== undefined || body.addressBudget !== undefined, 'Nothing to update');

const handler = adminApi({
  adminPermissions: { PATCH: 'settings:manage', DELETE: 'settings:manage' },
  fullAdminMethods: ['PATCH', 'DELETE'],
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .patch(
    asyncHandler(async (req, res) => {
      const { id } = req.query as { id?: string };
      if (!id) throw new BadRequestError('Assignment id required');
      const { reason: rawReason, ...limits } = parseOrBadRequest(patchSchema, req.body);
      const reason = parseAdminActionReason(rawReason);

      const updated = await withTransaction(async () => {
        const before = await packageInviterAssignmentRepository.findById(id);
        if (!before || before.revokedAt) throw new NotFoundError('Assignment not found');
        const after = await packageInviterAssignmentRepository.updateLimits(id, limits);
        if (!after) throw new NotFoundError('Assignment not found');
        await recordAdminActionFromRequest(req, {
          action: 'user.delegated_invite.assignment_updated',
          target: { kind: 'user', id: after.userId, displayName: after.userId },
          summary: 'changed an invite assignment limit',
          reason,
          changes: (['pendingCap', 'addressBudget'] as const)
            .filter(field => limits[field] !== undefined && before[field] !== after[field])
            .map(field => ({ field, before: before[field], after: after[field] })),
          details: { grantPackageId: after.grantPackageId, assignmentId: after.id },
        });
        return after;
      });
      res.status(200).json(updated);
    })
  )
  .delete(
    asyncHandler(async (req, res) => {
      const { id } = req.query as { id?: string };
      if (!id) throw new BadRequestError('Assignment id required');
      const revoked = await withTransaction(async () => {
        const row = await packageInviterAssignmentRepository.revoke(id);
        if (!row) throw new NotFoundError('Assignment not found');
        // Invites already sent stay redeemable; only new sends, cancels and resends stop.
        await recordAdminActionFromRequest(req, {
          action: 'user.delegated_invite.assignment_revoked',
          target: { kind: 'user', id: row.userId, displayName: row.userId },
          summary: 'revoked an invite assignment',
          details: { grantPackageId: row.grantPackageId, assignmentId: row.id },
        });
        return row;
      });
      res.status(200).json(revoked);
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
