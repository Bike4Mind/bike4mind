/**
 * PUT    /api/v1/published-pages/{public_id}/agent-permission - let the owner's API keys update the page at its
 *        current visibility without a browser confirmation.
 * DELETE /api/v1/published-pages/{public_id}/agent-permission - revoke that.
 *
 * JWT only (the contracts' `auth: 'jwtOnly'`): a key must never grant itself standing permission.
 */

import {
  revokePublishedPageAgentPermissionContract,
  setPublishedPageAgentPermissionContract,
  type PublishedPageAgentPermissionResource,
} from '@bike4mind/common';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { setAgentUpdatePermission } from '@server/services/publish/managePublishedPages';
import { declaredStatuses, withStatusMap } from '@server/publish/v1PublishedPageRoute';
import { loadManagedPage } from '@server/publish/publishedPageSubresources';
import { toPublishUser } from '@server/services/publish/annotations';

async function respond(
  user: Express.User,
  publicId: string,
  on: boolean
): Promise<PublishedPageAgentPermissionResource> {
  await loadManagedPage(user, publicId);
  const publishUser = toPublishUser(user);
  if (!publishUser) throw new NotFoundError('Published page not found', { errorCode: 'not_found' });
  const grant = await withStatusMap(
    () => setAgentUpdatePermission({ user: publishUser, publicId, on }),
    declaredStatuses([404])
  );
  return {
    agent_update_permission: grant && {
      visibility: grant.visibility,
      granted_at: grant.grantedAt.toISOString(),
    },
  };
}

const putRoute = nextRouteForContract(setPublishedPageAgentPermissionContract, {
  rateLimit: perUserRateLimit('PUT /api/v1/published-pages/[public_id]/agent-permission'),
}).put(async (req, res) => res.json(await respond(req.user, req.validatedParams.public_id, true)));

const deleteRoute = nextRouteForContract(revokePublishedPageAgentPermissionContract, {
  rateLimit: perUserRateLimit('DELETE /api/v1/published-pages/[public_id]/agent-permission'),
}).delete(async (req, res) => res.json(await respond(req.user, req.validatedParams.public_id, false)));

export const config = {
  api: { externalResolver: true },
};

export default dispatchByMethod({ PUT: putRoute, DELETE: deleteRoute });
