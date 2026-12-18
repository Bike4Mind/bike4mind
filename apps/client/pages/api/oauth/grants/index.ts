import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { oauthGrantRepository, oauthClientRepository } from '@bike4mind/database';
import {
  CreditHolderType,
  MCP_CONNECTOR_GRANT_SOURCE,
  creditsSpentInPeriod,
  monthlySpendPeriod,
} from '@bike4mind/common';
import { resolveApiKeyAccessTier } from '@bike4mind/server-utils/utils/apiKeyAccessGate';
import { connectorClientHost, redirectUriHost } from '@server/auth/mcpConnector/resource';

/**
 * Self-service view of the OAuth clients this user has approved.
 *
 * GET - list active (non-revoked) grants for the caller, enriched with the client name.
 *       Scoped to req.user.id, so one user can never see another's grants. An MCP connector's
 *       grant is `kind: 'connector'` and also carries its host, exposure ceiling and last use.
 *       The ceiling shown is the one connectorGrantAuth enforces: private without paid standing.
 */
const handler = baseApi({ auth: 'jwtOnly' }).get(
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const grants = await oauthGrantRepository.listActiveByUser(userId);

    const clientMap = await oauthClientRepository.findByClientIds(grants.map(g => g.clientId));
    const period = monthlySpendPeriod(new Date());
    const capsCeiling = grants.some(
      g => g.source === MCP_CONNECTOR_GRANT_SOURCE && (g.exposureCeiling ?? 'private') !== 'private'
    );
    // Same tier read as connectorGrantAuth. On a failed read the stored ceiling is shown, so the list (and revoke)
    // still loads; the connector itself is refused until the read succeeds.
    const nonSpending =
      capsCeiling &&
      (await resolveApiKeyAccessTier(
        req.user,
        { billingOwnerType: CreditHolderType.User, explicitScopeOnly: true },
        req
      ).then(
        tier => tier !== 'full',
        error => {
          req.logger?.warn('Could not read API access tier for Connected apps', { error });
          return false;
        }
      ));
    const enriched = grants.map(grant => {
      const connector = grant.source === MCP_CONNECTOR_GRANT_SOURCE;
      const client = clientMap.get(grant.clientId);
      // A dynamic registration names itself, so show where its code goes, as the consent screen does.
      const registeredHost =
        client?.registrationVerified !== undefined && client.redirectUris?.[0]
          ? redirectUriHost(client.redirectUris[0])
          : null;
      return {
        clientId: grant.clientId,
        // A metadata-document connector has no registration row, so fall back to the name it was approved under.
        clientName: client?.name ?? grant.clientName ?? grant.clientId,
        kind: connector ? 'connector' : 'app',
        clientHost: connector ? (connectorClientHost(grant.clientId) ?? registeredHost) : null,
        exposureCeiling: connector ? (nonSpending ? 'private' : (grant.exposureCeiling ?? 'private')) : null,
        lastUsedAt: grant.lastUsedAt ?? null,
        scopes: grant.scopes,
        // updatedAt reflects the most-recent consent (upsertGrant always writes $set, which bumps it),
        // so after a revoke + re-approve the date shows the latest approval, not the first.
        approvedAt: grant.updatedAt,
        monthlySpendCap: grant.monthlySpendCap ?? null,
        monthSpentCredits: creditsSpentInPeriod(grant.monthSpend, period),
      };
    });

    return res.status(200).json({ grants: enriched });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
