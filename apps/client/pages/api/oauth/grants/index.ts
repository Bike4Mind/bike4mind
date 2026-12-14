import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { oauthGrantRepository, oauthClientRepository } from '@bike4mind/database';
import { MCP_CONNECTOR_GRANT_SOURCE, creditsSpentInPeriod, monthlySpendPeriod } from '@bike4mind/common';
import { connectorClientHost } from '@server/auth/mcpConnector/resource';

/**
 * Self-service view of the OAuth clients this user has approved.
 *
 * GET - list active (non-revoked) grants for the caller, enriched with the client name.
 *       Scoped to req.user.id, so one user can never see another's grants. An MCP connector's
 *       grant is `kind: 'connector'` and also carries its host, exposure ceiling and last use.
 */
const handler = baseApi({ auth: 'jwtOnly' }).get(
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const grants = await oauthGrantRepository.listActiveByUser(userId);

    const clientMap = await oauthClientRepository.findByClientIds(grants.map(g => g.clientId));
    const period = monthlySpendPeriod(new Date());
    const enriched = grants.map(grant => {
      const connector = grant.source === MCP_CONNECTOR_GRANT_SOURCE;
      return {
        clientId: grant.clientId,
        // A metadata-document connector has no registration row, so fall back to the name it was approved under.
        clientName: clientMap.get(grant.clientId)?.name ?? grant.clientName ?? grant.clientId,
        kind: connector ? 'connector' : 'app',
        clientHost: connector ? connectorClientHost(grant.clientId) : null,
        exposureCeiling: connector ? (grant.exposureCeiling ?? 'private') : null,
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
