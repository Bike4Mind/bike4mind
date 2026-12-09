import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { getOAuthClient, rotateOAuthClientSecret } from '@bike4mind/database';
import { ApiKeyScope, assertFullAdmin, isFullAdmin } from '@bike4mind/common';

const handler = adminApi({
  adminPermissions: { POST: 'identity:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(async (req, res) => {
  const { id } = req.query;
  if (typeof id !== 'string' || !id) throw new BadRequestError('OAuth client id required');

  // Same trust-anchor rule as PATCH: a first-party client's secret stays with full admins.
  if (!isFullAdmin(req.user) && (await getOAuthClient(id)).clientType === 'first-party')
    assertFullAdmin(req.user, 'rotate the secret of a first-party OAuth client');

  const result = await rotateOAuthClientSecret(id);

  await recordAdminActionFromRequest(req, {
    action: 'oauth_client.secret_rotated',
    target: { kind: 'oauthClient', id: result.client.id, displayName: result.client.name },
    summary: 'rotated the client secret',
    details: { clientId: result.client.clientId },
  });

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(result);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
