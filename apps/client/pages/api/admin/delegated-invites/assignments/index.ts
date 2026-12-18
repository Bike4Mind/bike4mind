import { ApiKeyScope, assertCanActOnAdminTarget, ConflictError, MAX_INVITER_PENDING_CAP } from '@bike4mind/common';
import {
  grantPackageRepository,
  packageInviterAssignmentRepository,
  registrationInviteRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError, NotFoundError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { z } from 'zod';

const listQuerySchema = z.object({
  userId: z.string().min(1).optional(),
  grantPackageId: z.string().min(1).optional(),
  includeRevoked: z.enum(['1']).optional(),
});

const assignSchema = z
  .object({
    userId: z.string().min(1),
    grantPackageId: z.string().min(1),
    pendingCap: z.number().int().min(1).max(MAX_INVITER_PENDING_CAP).optional(),
  })
  .strict();

const handler = adminApi({
  adminPermissions: { GET: 'support:read', POST: 'settings:manage' },
  fullAdminMethods: ['POST'],
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(
    asyncHandler(async (req, res) => {
      const query = parseOrBadRequest(listQuerySchema, req.query);
      const now = new Date();
      const rows = await packageInviterAssignmentRepository.list({
        userId: query.userId,
        grantPackageId: query.grantPackageId,
        includeRevoked: query.includeRevoked === '1',
      });
      const users = new Map(
        (await userRepository.findByIds(Array.from(new Set(rows.map(row => row.userId))))).map(
          user => [String(user.id), user] as const
        )
      );
      const packageNames = new Map(
        await Promise.all(
          Array.from(new Set(rows.map(row => row.grantPackageId))).map(
            async id => [id, (await grantPackageRepository.findById(id))?.name ?? null] as const
          )
        )
      );
      const data = await Promise.all(
        rows.map(async row => {
          const user = users.get(row.userId);
          const [pendingCount, redeemedCount] = await Promise.all([
            registrationInviteRepository.countPendingDelegated(row.userId, row.grantPackageId, now),
            registrationInviteRepository.countRedeemedDelegated(row.userId, row.grantPackageId),
          ]);
          return {
            ...row,
            pendingCount,
            redeemedCount,
            packageName: packageNames.get(row.grantPackageId) ?? null,
            user: user ? { id: row.userId, email: user.email ?? null, name: user.name ?? null } : null,
          };
        })
      );
      res.status(200).json({ data });
    })
  )
  .post(
    asyncHandler(async (req, res) => {
      const body = parseOrBadRequest(assignSchema, req.body);
      const pkg = await grantPackageRepository.findById(body.grantPackageId);
      if (!pkg) throw new NotFoundError('Grant package not found');
      if (!pkg.active) throw new BadRequestError('This package is inactive and cannot be assigned');
      if (pkg.inviterDefaultPendingCap == null)
        throw new BadRequestError('This package cannot be assigned to inviters');
      if (pkg.dailyCap == null) throw new BadRequestError('An assignable package needs a daily cap');
      const target = await userRepository.findById(body.userId);
      if (!target) throw new NotFoundError('User not found');
      assertCanActOnAdminTarget(req.user, target, 'assign invite packages to');
      const pendingCap = body.pendingCap ?? pkg.inviterDefaultPendingCap;

      const assignment = await withTransaction(async () => {
        const created = await packageInviterAssignmentRepository.assign({
          userId: target.id,
          grantPackageId: pkg.id,
          pendingCap,
          grantedBy: req.user.id,
        });
        if (!created) throw new ConflictError('This user already holds an assignment for this package');
        await recordAdminActionFromRequest(req, {
          action: 'user.delegated_invite.assignment_created',
          target: { kind: 'user', id: target.id, displayName: target.email ?? target.username },
          summary: `assigned ${pkg.name} to invite with a pending cap of ${pendingCap}`,
          details: { grantPackageId: pkg.id, assignmentId: created.id, pendingCap },
        });
        return created;
      });
      res.status(201).json(assignment);
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
