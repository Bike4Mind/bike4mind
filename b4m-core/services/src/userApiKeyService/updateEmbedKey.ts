import {
  ApiKeyScope,
  EmbedBrandingSchema,
  EMBED_MAX_DATA_SOURCES,
  EmbedOriginsSchema,
  IAgentRepository,
  IOrganizationRepository,
  isAgentOwnedByEmbedKey,
  IUserApiKeyDocument,
  IUserApiKeyRepository,
  secureParameters,
  BadRequestError,
  NotFoundError,
} from '@bike4mind/common';
import { z } from 'zod';
import { resolveOwnedApiKey } from './resolveOwnedApiKey';

const updateEmbedKeySchema = z.object({
  keyId: z.string(),
  // Every field optional: only the provided fields change. `allowedOrigins`
  // reuses the common schema (dedup + cap; each entry must be an
  // already-normalized exact https origin). Host-aware first-party rejection
  // lives at the route, which has the runtime host.
  agentId: z.string().min(1).optional(),
  allowedOrigins: EmbedOriginsSchema.optional(),
  branding: EmbedBrandingSchema.optional(),
  // `[]` explicitly turns identified mode off for the key.
  identifiedClientIds: z.array(z.string().min(1).max(200)).max(10).optional(),
  identifiedOnly: z.boolean().optional(),
  // Custom MCP connection ids; `[]` clears. Ownership and policy are checked at the route.
  dataSources: z.array(z.string().min(1).max(64)).max(EMBED_MAX_DATA_SOURCES).optional(),
});

export type UpdateEmbedKeyParameters = z.infer<typeof updateEmbedKeySchema>;

interface UpdateEmbedKeyAdapters {
  db: {
    userApiKeys: IUserApiKeyRepository;
    organizations: Pick<IOrganizationRepository, 'findIdsAdministeredBy'>;
    /**
     * Needed to verify the agent when a rebind is requested (`agentId` provided). REQUIRED so
     * the ownership check can never be skipped: an optional-but-throwing type let an out-of-repo
     * @bike4mind/services consumer compile clean and break at runtime. The runtime guard below
     * stays as defense in depth against a caller that bypasses the type. See createUserApiKey.
     */
    agents: Pick<IAgentRepository, 'findById'>;
  };
}

export interface UpdateEmbedKeyResult {
  id: string;
  name: string;
  agentId?: string;
  allowedOrigins?: string[];
  identifiedClientIds?: string[];
  identifiedOnly?: boolean;
  dataSources?: string[];
  branding?: {
    primaryColor?: string;
    logoUrl?: string;
    displayName?: string;
    hideBranding?: boolean;
  };
}

/**
 * Configure an existing embed key (epic #41 Phase E): rebind the agent, replace
 * the origin allow-list, or update the branding fields. Only keys carrying the
 * `embed:chat` scope can be configured - the embed fields are meaningless on any
 * other key (mirrors the create-side coherence invariant). Absent fields are
 * left untouched; `allowedOrigins: []` explicitly clears the allow-list.
 *
 * Scoped by resolveOwnedApiKey (the key's minter, or an admin of the org it is
 * billed to), so an org admin can configure any key billed to an org they
 * administer, not just keys they minted. The [id] route resolves the branding
 * owner through that same function, which is what keeps its white-label gate
 * from ever being narrower than this write.
 */
export const updateEmbedKey = async (
  userId: string,
  parameters: UpdateEmbedKeyParameters,
  adapters: UpdateEmbedKeyAdapters
): Promise<UpdateEmbedKeyResult> => {
  const { db } = adapters;
  const params = secureParameters(parameters, updateEmbedKeySchema);

  const apiKey = await resolveOwnedApiKey(userId, params.keyId, { db });
  if (!apiKey) {
    throw new NotFoundError('API key not found');
  }
  if (!apiKey.scopes.includes(ApiKeyScope.EMBED_CHAT)) {
    throw new BadRequestError('Only embed:chat keys can be configured with embed settings');
  }

  // Agent-ownership IS enforced at bind time: the agent must belong to the org the
  // key bills or to its owner. This used to be deferred to the runtime consumer,
  // which left a key rebindable to another tenant's agent. The runtime checks stay
  // (a bound agent can change hands afterwards) but this is now an access boundary.
  const patch: Partial<IUserApiKeyDocument> = { id: apiKey.id };
  if (params.agentId !== undefined) {
    // Fail closed: the type requires `agents`, so this only fires for a caller that bypassed the
    // type. The ownership check must never be skipped on a rebind.
    if (!db.agents) {
      throw new BadRequestError('agents adapter is required to configure an embed:chat key');
    }
    const agent = await db.agents.findById(params.agentId);
    if (!agent || !isAgentOwnedByEmbedKey(agent, apiKey)) {
      throw new BadRequestError('agentId must reference an agent owned by the billing organization or the key owner');
    }
    // An org admin may configure a teammate's key, but only the owner of a personal agent may publish it.
    if (!isAgentOwnedByEmbedKey(agent, { organizationId: apiKey.organizationId, userId })) {
      throw new BadRequestError('Only the owner of a personal agent can bind it to an embed key');
    }
    patch.agentId = params.agentId;
  }
  if (params.allowedOrigins !== undefined) patch.allowedOrigins = params.allowedOrigins;
  if (params.branding !== undefined) patch.branding = params.branding;
  if (params.identifiedClientIds !== undefined) patch.identifiedClientIds = [...new Set(params.identifiedClientIds)];
  if (params.identifiedOnly !== undefined) patch.identifiedOnly = params.identifiedOnly;
  if (params.dataSources !== undefined) patch.dataSources = [...new Set(params.dataSources)];

  Object.assign(apiKey, patch);
  await db.userApiKeys.update(patch);

  return {
    id: apiKey.id,
    name: apiKey.name,
    agentId: apiKey.agentId,
    allowedOrigins: apiKey.allowedOrigins,
    identifiedClientIds: apiKey.identifiedClientIds,
    identifiedOnly: apiKey.identifiedOnly,
    dataSources: apiKey.dataSources,
    branding: apiKey.branding,
  };
};
