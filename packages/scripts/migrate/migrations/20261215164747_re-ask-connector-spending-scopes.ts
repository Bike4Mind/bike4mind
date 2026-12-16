import { OAuthGrantModel, OAuthRefreshTokenModel } from '@bike4mind/database';
import { type MigrationFile } from './index';

// Literals, not the live constants: a migration keeps meaning what it meant when it was written.
const CONNECTOR_SOURCE = 'mcp-connector';
const SPENDING_SCOPES = ['ai:chat', 'ai:generate', 'bob:run'];

type FamilyRow = { userId: string; clientId: string; scopes: string[]; revokedAt?: Date | null };
type GrantRow = FamilyRow & { source: string; monthlySpendCap?: number | null };

/**
 * Asks MCP connectors to opt in to the credit-spending scopes on the consent screen that sets a monthly spend cap:
 * removes those scopes from every active connector grant with no cap, and from its live token families.
 *
 * A family is narrowed with its grant because a token whose scopes its grant no longer covers is refused outright
 * (apps/client/server/auth/mcpConnector/accessToken.ts). Narrowed, the connector keeps its other permissions and gets
 * a step-up challenge when it next calls a spending tool. A family holding only spending scopes is left as it is, so
 * it is refused and the host signs in again, rather than holding a token with no scopes.
 */
const migration: MigrationFile = {
  id: 20261215164747,
  name: 're-ask connector spending scopes',
  rerunSafe:
    'Each grant is narrowed after its token families, so a grant left over by a partial run is still selected, and removing scopes already removed changes nothing.',

  up: async () => {
    // Raw collections: a grant's updatedAt is its approval time, which this must not move.
    const grants = OAuthGrantModel.db.collection<GrantRow>(OAuthGrantModel.collection.collectionName);
    const families = OAuthRefreshTokenModel.db.collection<FamilyRow>(OAuthRefreshTokenModel.collection.collectionName);
    const uncapped = {
      source: CONNECTOR_SOURCE,
      revokedAt: null,
      monthlySpendCap: null,
      scopes: { $in: SPENDING_SCOPES },
    };
    let narrowed = 0;
    for await (const grant of grants.find(uncapped, { projection: { userId: 1, clientId: 1 } })) {
      // update-validators-off: native driver, which has no validators; keeps updatedAt
      await families.updateMany(
        {
          userId: grant.userId,
          clientId: grant.clientId,
          revokedAt: null,
          scopes: { $elemMatch: { $nin: SPENDING_SCOPES } },
        },
        { $pullAll: { scopes: SPENDING_SCOPES } }
      );
      // update-validators-off: native driver, which has no validators; keeps updatedAt
      const result = await grants.updateOne({ _id: grant._id, ...uncapped }, { $pullAll: { scopes: SPENDING_SCOPES } });
      narrowed += result.modifiedCount;
    }
    console.log(`Removed the spending scopes from ${narrowed} connector grant(s)`);
  },

  // Only the user can give these scopes back, by consenting again.
  down: async () => {},
};

export default migration;
