import type { Request } from 'express';
import { ApiKeyScope, BadRequestError } from '@bike4mind/common';
import {
  inviteRepository,
  spaceAuditRepository,
  spaceRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { spaceService } from '@bike4mind/services';
import { adminApi } from '@server/middlewares/adminApi';
import { rescopeUserSubscriptions } from '@server/websocket/rescopeUserSubscriptions';
import {
  parseAdminActionReason,
  recordAdminActionFromRequest,
  userAuditTarget,
} from '@bike4mind/server-utils/utils/adminAudit';

const readParams = (req: Request) => {
  const { id, userId } = req.query;
  if (typeof id !== 'string' || !id || typeof userId !== 'string' || !userId) {
    throw new BadRequestError('Space and user id required');
  }
  return { spaceId: id, userId };
};

/** Removes a non-owner member and blocks them from rejoining by link. No notice goes to the removed member. */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { DELETE: 'orgs:manage' },
}).delete(async (req, res) => {
  const { spaceId, userId } = readParams(req);
  const reason = parseAdminActionReason((req.body as { reason?: unknown } | undefined)?.reason);

  await withTransaction(async () => {
    const space = await spaceService.adminRemoveMember(
      req.user,
      { spaceId, userId },
      {
        db: {
          spaces: spaceRepository,
          spaceAudit: spaceAuditRepository,
          invites: inviteRepository,
          users: userRepository,
        },
      }
    );
    const role = space.members.find(member => member.userId === userId)?.role;
    const target = await userAuditTarget(userId);
    await recordAdminActionFromRequest(req, {
      action: 'space.member.removed',
      target,
      summary: `removed ${target.displayName} from Space ${space.name}`,
      reason,
      details: { spaceId: space.id, spaceName: space.name, role },
    });
  });

  await rescopeUserSubscriptions([userId], req.logger);
  return res.json({ spaceId, userId });
});

export const config = { api: { externalResolver: true } };
export default handler;
