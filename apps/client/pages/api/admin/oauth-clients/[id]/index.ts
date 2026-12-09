import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { getOAuthClient, updateOAuthClient } from '@bike4mind/database';
import { userApiKeyRepository } from '@bike4mind/database/auth';
import { endKeyRealtimeConnections } from '@server/utils/adminApiKeyActions';
import { ApiKeyScope, assertFullAdmin, isFullAdmin, updateOAuthClientSchema } from '@bike4mind/common';

const handler = adminApi({
  adminPermissions: { PATCH: 'identity:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
}).patch(async (req, res) => {
  const { id } = req.query;
  if (typeof id !== 'string' || !id) throw new BadRequestError('OAuth client id required');

  const input = parseOrBadRequest(updateOAuthClientSchema, req.body);
  // identity:manage covers the client's own settings; its federated sign-in trust stays with full admins.
  if (input.federatedIdp !== undefined)
    assertFullAdmin(req.user, "change an OAuth client's federated identity provider");
  // A first-party client skips consent and mints a full session, so its redirects and state are a trust anchor.
  if (!isFullAdmin(req.user) && (await getOAuthClient(id)).clientType === 'first-party')
    assertFullAdmin(req.user, 'change a first-party OAuth client');
  const { before, after } = await updateOAuthClient(id, input);

  // After the flip, so no new mint can land behind the sweep; ai-token re-checks the client after it mints.
  // Runs on every isActive=false write, not only the transition, so a failed sweep is retried by resending it.
  let revokedExchangeKeys: number | undefined;
  let sweepError: unknown;
  if (input.isActive === false && !after.isActive) {
    try {
      const { revokedCount, keyIds } = await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId(
        after.clientId,
        { revokedBy: req.user.impersonatedBy ?? req.user.id, revokedReason: 'OAuth client deactivated' }
      );
      revokedExchangeKeys = revokedCount;
      await Promise.all(keyIds.map(keyId => endKeyRealtimeConnections(keyId, req.logger)));
    } catch (err) {
      // The deactivation already landed, so it is audited before the failure surfaces.
      sweepError = err;
    }
  }

  const action =
    input.isActive !== undefined && input.isActive !== before.isActive
      ? input.isActive
        ? ('oauth_client.activated' as const)
        : ('oauth_client.deactivated' as const)
      : ('oauth_client.updated' as const);

  await recordAdminActionFromRequest(req, {
    action,
    target: { kind: 'oauthClient', id: after.id, displayName: after.name },
    summary:
      action === 'oauth_client.updated' ? 'updated the OAuth client' : `${action.split('.')[1]} the OAuth client`,
    changes: [
      { field: 'redirectUris', before: before.redirectUris, after: after.redirectUris },
      {
        field: 'postLogoutRedirectUris',
        before: before.postLogoutRedirectUris,
        after: after.postLogoutRedirectUris,
      },
      { field: 'isActive', before: before.isActive, after: after.isActive },
      { field: 'allowedScopes', before: before.allowedScopes, after: after.allowedScopes },
      { field: 'federatedIdp', before: before.federatedIdp ?? null, after: after.federatedIdp ?? null },
      { field: 'rateLimit', before: before.rateLimit ?? null, after: after.rateLimit ?? null },
      {
        field: 'unpaidAccountLimits',
        before: before.unpaidAccountLimits ?? null,
        after: after.unpaidAccountLimits ?? null,
      },
      {
        field: 'unpaidAccountsAllowed',
        before: before.unpaidAccountsAllowed ?? null,
        after: after.unpaidAccountsAllowed ?? null,
      },
    ],
    details: { clientId: after.clientId, ...(revokedExchangeKeys !== undefined ? { revokedExchangeKeys } : {}) },
  });

  if (sweepError) throw sweepError;

  res.status(200).json(after);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
