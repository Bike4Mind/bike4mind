import * as userApiKeyService from '@bike4mind/services/userApiKeyService';
import { userApiKeyRepository } from '@bike4mind/database/auth';
import { agentRepository, organizationRepository } from '@bike4mind/database';
import { baseApi } from '@server/middlewares/baseApi';
import { assertNotOrgServiceAccount } from '@server/auth/assertNotOrgServiceAccount';
import { validateEmbedBranding, validateEmbedKeyOrigins } from '@server/services/publish';
import { gateEmbedBrandingWrite } from '@server/entitlements/embedKeyEntitlement';
import { logEventSafe } from '@bike4mind/server-utils/utils/analyticsLog';
import { ApiKeyScope, IEmbedBranding, UserApiKeyEvents } from '@bike4mind/common';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { validateEmbedDataSources } from '@server/embed/embedDataSources';

interface UpdateEmbedKeyRequest {
  /** Embed key configuration (epic #41 Phase E). Only provided fields change. */
  agentId?: string;
  allowedOrigins?: string[];
  branding?: IEmbedBranding;
  /** OAuth clients allowed to mint identified (user-pays) sessions; `[]` turns it off. */
  identifiedClientIds?: string[];
  /** Signed-in only: refuse anonymous (owner-paid) sessions on this key. */
  identifiedOnly?: boolean;
  /** Custom MCP connection ids the bubble may read from (key creator only); `[]` clears. */
  dataSources?: string[];
}

// Neither method is admin-gated at the route: the services resolve the key by
// ownership - the minter, or an admin of the org the key is billed to (mirroring
// the org-admin-aware LIST route). A caller who is neither gets a not-found.
const handler = baseApi({
  requiredScopes: [ApiKeyScope.API_KEYS_MANAGE, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .patch(
    asyncHandler<{}, unknown, UpdateEmbedKeyRequest, { id: string }>(async (req, res) => {
      const userId = req.user?.id;
      assertNotOrgServiceAccount(req.user);
      const keyId = req.query.id;
      const { agentId, allowedOrigins, branding, identifiedClientIds, identifiedOnly, dataSources } = req.body;

      if (!keyId) throw new BadRequestError('Invalid key ID');
      if (
        agentId === undefined &&
        allowedOrigins === undefined &&
        branding === undefined &&
        identifiedClientIds === undefined &&
        identifiedOnly === undefined &&
        dataSources === undefined
      ) {
        throw new BadRequestError('Nothing to update');
      }

      // Host-aware origin screen lives here (needs the runtime app host); the
      // service re-validates format/dedup/cap and the embed-scope invariant.
      let embedOrigins = allowedOrigins;
      if (allowedOrigins !== undefined) {
        const originsCheck = validateEmbedKeyOrigins(allowedOrigins);
        if (!originsCheck.ok) {
          throw new BadRequestError(originsCheck.error);
        }
        embedOrigins = originsCheck.value;
      }

      // Branding format screen (hex color, https logo, caps); the service
      // re-validates with the same shared schema. The whitelabel write gate then
      // blocks only an unentitled hideBranding *elevation* against the key OWNER's
      // plan (same rule as the authoritative read gate); pass the stored value so
      // an unentitled member editing an unrelated branding field cannot clobber
      // white-label the org already earned.
      const brandingCheck = validateEmbedBranding(branding);
      if (!brandingCheck.ok) {
        throw new BadRequestError(brandingCheck.error);
      }
      // The stored value + owner only matter for an incoming hideBranding
      // elevation; skip the extra read on the common color/logo/name-only edit
      // (the gate is a no-op there anyway, and updateEmbedKey re-fetches the doc).
      let gatedBranding = brandingCheck.value;
      if (brandingCheck.value?.hideBranding === true) {
        // Resolve the elevation against the key's billing owner, not the caller.
        // Same minter-then-org-admin resolution as updateEmbedKey (shared via
        // resolveOwnedApiKey, so the two can no longer drift), so an org admin
        // editing a teammate's org key gates against the org's owner (matching the
        // ownerHasWhitelabel flag the LIST route computes). A key the caller neither
        // minted nor administers stays unresolved and fails closed to stripped;
        // updateEmbedKey then throws not-found regardless.
        const existing = await userApiKeyService.resolveOwnedApiKey(userId, keyId, {
          db: { userApiKeys: userApiKeyRepository, organizations: organizationRepository },
        });
        gatedBranding = existing
          ? await gateEmbedBrandingWrite(
              existing,
              brandingCheck.value,
              existing.branding?.hideBranding === true,
              existing.id
            )
          : { ...brandingCheck.value, hideBranding: false };
      }

      // Ownership and policy need the connection store, so they are checked here; the service
      // re-validates the shape. Clearing (`[]`) stays open to anyone who can configure the key.
      if (Array.isArray(dataSources) && dataSources.length > 0) {
        const existing = await userApiKeyService.resolveOwnedApiKey(userId, keyId, {
          db: { userApiKeys: userApiKeyRepository, organizations: organizationRepository },
        });
        if (existing) await validateEmbedDataSources({ callerId: userId, apiKey: existing, ids: dataSources });
      }

      const updated = await userApiKeyService.updateEmbedKey(
        userId,
        {
          keyId,
          agentId,
          allowedOrigins: embedOrigins,
          branding: gatedBranding,
          identifiedClientIds,
          identifiedOnly,
          dataSources,
        },
        { db: { userApiKeys: userApiKeyRepository, organizations: organizationRepository, agents: agentRepository } }
      );

      await logEventSafe(
        {
          userId,
          type: UserApiKeyEvents.UPDATED,
          metadata: {
            keyId,
            name: updated.name,
            updatedFields: [
              ...(agentId !== undefined ? ['agentId'] : []),
              ...(allowedOrigins !== undefined ? ['allowedOrigins'] : []),
              ...(branding !== undefined ? ['branding'] : []),
              ...(identifiedClientIds !== undefined ? ['identifiedClientIds'] : []),
              ...(identifiedOnly !== undefined ? ['identifiedOnly'] : []),
              ...(dataSources !== undefined ? ['dataSources'] : []),
            ],
          },
        },
        { ability: req.ability },
        req.logger
      );

      return res.status(200).json(updated);
    })
  )
  // Removal is list hygiene, not a security control: `deleteUserApiKey` refuses
  // anything but an already-revoked key (409), so the revocation that actually
  // kills the credential - and stamps its audit trail - always came first.
  .delete(
    asyncHandler<{}, unknown, unknown, { id: string }>(async (req, res) => {
      const userId = req.user?.id;
      assertNotOrgServiceAccount(req.user);
      const keyId = req.query.id;

      if (!keyId) throw new BadRequestError('Invalid key ID');

      const { name } = await userApiKeyService.deleteUserApiKey(
        userId,
        { keyId },
        { db: { userApiKeys: userApiKeyRepository, organizations: organizationRepository } }
      );

      await logEventSafe(
        {
          userId,
          type: UserApiKeyEvents.DELETED,
          metadata: { keyId, name },
        },
        { ability: req.ability },
        req.logger
      );

      return res.status(200).json({ success: true });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
