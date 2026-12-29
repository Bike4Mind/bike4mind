import * as userApiKeyService from '@bike4mind/services/userApiKeyService';
import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';
import { agentRepository } from '@bike4mind/database/models/ai/AgentModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { baseApi } from '@server/middlewares/baseApi';
import { getApiKeyLegacyStatus, LEGACY_API_KEY_WINDOW } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { assertNotOrgServiceAccount } from '@server/auth/assertNotOrgServiceAccount';
import { validateEmbedBranding, validateEmbedKeyOrigins } from '@server/services/publish/embedOrigins';
import {
  embedKeyOwnerHasEntitlement,
  gateEmbedBrandingWrite,
  type EmbedKeyOwnerRef,
} from '@server/entitlements/embedKeyEntitlement';
import { EMBED_WHITELABEL_ENTITLEMENT_KEY } from '@bike4mind/server-utils/lib/entitlements/registry';
import { logEventSafe } from '@bike4mind/server-utils/utils/analyticsLog';
import { resolveApiKeyTrust } from '@bike4mind/server-utils/utils/apiKeyTrust';
import {
  ApiKeyScope,
  CreditHolderType,
  IEmbedBranding,
  IUserApiKey,
  IUserApiKeyDocument,
  UserApiKeyEvents,
  type ApiKeyExposureCeiling,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import {
  USER_API_KEY_SCOPE_VALUES,
  isApiKeyScopeOffered,
  isKnownApiKeyScope,
} from '@bike4mind/server-utils/app/constants/apiKeyScopes';
import { resolveApiKeyScopeAccess } from '@server/entitlements/apiKeyScopeAccess';
import { assertApiKeyMintAllowed } from '@bike4mind/server-utils/utils/apiKeyAccessGate';
import { refreshSignupRiskScore } from '@server/auth/signupRiskScore';
import { requireStepUp } from '@server/auth/stepUp';
import { requestRiskEvidenceRefresh } from '@bike4mind/server-utils/auth/riskEvidence';
import { Request } from 'express';

interface CreateApiKeyRequest {
  name: string;
  scopes: string[];
  expiresAt?: string;
  rateLimit?: {
    requestsPerMinute: number;
    requestsPerDay: number;
  };
  /**
   * When set, mint an org-billed key: its AI usage debits this organization's
   * credit pool instead of the minter. Only allowed for org owners/managers
   * (and platform admins) - enforced below.
   */
  organizationId?: string;
  /** MCP key: admitted only on routes naming a scope it holds. Session callers only; only `true` is valid. */
  explicitScopeOnly?: true;
  exposureCeiling?: ApiKeyExposureCeiling;
  /** Embed key (epic #41): the agent to bind, its https origin allow-list, and optional branding. */
  agentId?: string;
  allowedOrigins?: string[];
  branding?: IEmbedBranding;
  /** Embed key: lifetime spend ceiling in credits. Validated by the service. */
  spendCap?: number;
}

/** Deduplicate keys by id, preserving first occurrence (newest-first order). */
function dedupeById(keys: IUserApiKeyDocument[]): IUserApiKeyDocument[] {
  const seen = new Set<string>();
  return keys.filter(key => (seen.has(key.id) ? false : (seen.add(key.id), true)));
}

/**
 * Cache key for a key's resolved billing owner. The same minter can own a
 * personal key (owner = self) and an org-billed key (owner = org.userId) that
 * resolve to different plans, so key on the owner tuple - never on `userId`.
 */
function ownerCacheKey(key: IUserApiKeyDocument): string {
  return `${key.billingOwnerType ?? CreditHolderType.User}:${key.organizationId ?? key.userId}`;
}

/**
 * Serialize a repo result before attaching a computed field. The finders return
 * hydrated Mongoose docs whose `toJSON` emits only schema paths, so assigning a
 * non-schema field to the doc (or spreading it) would drop it; serialize first.
 * Falls back to a shallow copy for lean/plain-object results (e.g. in tests).
 */
function serializeKey(key: IUserApiKeyDocument): IUserApiKey {
  const doc = key as IUserApiKeyDocument & { toJSON?: () => IUserApiKey };
  return typeof doc.toJSON === 'function' ? doc.toJSON() : { ...key };
}

/**
 * The list mixes a caller's own keys with every key billed to an org they administer, so most
 * rows describe someone else's activity. `metadata.clientIP`, `metadata.userAgent` and the
 * `baseline` (which carries `commonIPs`) are the minter's location and device history --
 * administering the billing org does not entitle a viewer to that. Everything the management
 * UI actually renders (name, scopes, usage counts, createdFrom, timestamps) is untouched.
 */
function redactForNonMinter(json: IUserApiKey, isMinter: boolean): IUserApiKey {
  if (isMinter || !json.metadata) return json;

  const { clientIP: _ip, userAgent: _ua, baseline: _baseline, ...safeMetadata } = json.metadata;
  return { ...json, metadata: safeMetadata };
}

const handler = baseApi({
  requiredScopes: [ApiKeyScope.API_KEYS_MANAGE, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .get(async (req, res) => {
    const userId = req.user?.id;
    assertNotOrgServiceAccount(req.user);

    // Opt-in so the documented public API keeps its active-only default; the
    // management UIs pass it to render revoked keys as `Revoked` rows.
    const listOptions = { includeDisabled: req.query.includeDisabled === 'true' };

    // Personal keys (minted by this user) plus every key billed to an org this
    // user administers - so any org admin sees the org's keys, not just the minter.
    const [personalKeys, administeredOrgIds] = await Promise.all([
      userApiKeyService.listUserApiKeys(userId, { db: { userApiKeys: userApiKeyRepository } }, listOptions),
      organizationRepository.findIdsAdministeredBy(userId, 'manageKeys'),
    ]);

    const orgKeyLists = await Promise.all(
      administeredOrgIds.map(orgId =>
        userApiKeyService.listOrganizationApiKeys(orgId, { db: { userApiKeys: userApiKeyRepository } }, listOptions)
      )
    );

    const keys = dedupeById([...personalKeys, ...orgKeyLists.flat()]);

    // Expose whether each embed key's billing OWNER holds the white-label plan,
    // so the Configure UI gates the hide-branding toggle on the owner (matching
    // the serve/write rule) instead of the viewer. Resolve once per distinct
    // owner - a list spanning many keys but few owners pays a handful of lookups.
    const embedKeys = keys.filter(key => key.scopes.includes(ApiKeyScope.EMBED_CHAT));
    const uniqueOwners = new Map<string, IUserApiKeyDocument>();
    for (const key of embedKeys) {
      const cacheKey = ownerCacheKey(key);
      if (!uniqueOwners.has(cacheKey)) uniqueOwners.set(cacheKey, key);
    }
    const ownerHasWhitelabel = new Map<string, boolean>();
    await Promise.all(
      [...uniqueOwners].map(async ([cacheKey, key]) => {
        ownerHasWhitelabel.set(
          cacheKey,
          await embedKeyOwnerHasEntitlement(key, EMBED_WHITELABEL_ENTITLEMENT_KEY, key.id)
        );
      })
    );

    const now = new Date();
    const payload = keys.map(key => {
      const json = {
        ...redactForNonMinter(serializeKey(key), key.userId === userId),
        ...getApiKeyLegacyStatus(key, now, LEGACY_API_KEY_WINDOW),
      };
      return key.scopes.includes(ApiKeyScope.EMBED_CHAT)
        ? { ...json, ownerHasWhitelabel: ownerHasWhitelabel.get(ownerCacheKey(key)) ?? false }
        : json;
    });

    return res.json(payload);
  })
  .post(async (req: Request<{}, unknown, CreateApiKeyRequest>, res) => {
    const userId = req.user?.id;
    assertNotOrgServiceAccount(req.user);
    const { name, scopes, expiresAt, rateLimit, organizationId, agentId, allowedOrigins, branding, spendCap } =
      req.body;
    const { explicitScopeOnly, exposureCeiling } = req.body;

    // An MCP key and its exposure ceiling are set by a person in a session; a key minting a key could widen its own reach.
    if ((explicitScopeOnly !== undefined || exposureCeiling !== undefined) && req.apiKeyInfo) {
      throw new ForbiddenError('An MCP key can only be created from a signed-in session');
    }

    // Reject any scope outside the self-service allowlist. ADMIN, CC_BRIDGE, and
    // other dedicated-flow scopes are intentionally absent from USER_API_KEY_SCOPE_VALUES
    // and must never be reachable here, regardless of what the request body contains.
    const requestedScopes = Array.isArray(scopes) ? scopes : [];
    const invalidScopes = requestedScopes.filter(s => !USER_API_KEY_SCOPE_VALUES.includes(s));
    if (invalidScopes.length > 0) {
      throw new BadRequestError(`Scope not allowed: ${invalidScopes.join(', ')}`);
    }

    // Product and contributed scopes need their product or entitlement too: the New-Key modal hides
    // them from users without it, and this keeps a hand-built request from minting one anyway.
    const scopeAccess = await resolveApiKeyScopeAccess(req);
    const unentitledScopes = requestedScopes.filter(s => !isApiKeyScopeOffered(s, scopeAccess));
    if (unentitledScopes.length > 0) {
      throw new ForbiddenError(`Scope not available on your account: ${unentitledScopes.join(', ')}`);
    }
    // A persona-mint key creates accounts, so it needs a fresh sign-in; an API key caller has no
    // session to verify and is refused.
    if (requestedScopes.includes(ApiKeyScope.PERSONAS_MINT)) await requireStepUp(req);

    // Authorize org-billed minting: caller must administer the org (owner or
    // manager) or be a platform admin. Fail closed on anything else.
    if (organizationId) {
      const administeredOrgIds = await organizationRepository.findIdsAdministeredBy(userId, 'manageKeys');
      const mayBillOrg = req.user?.isAdmin || administeredOrgIds.includes(organizationId);
      if (!mayBillOrg) {
        throw new ForbiddenError('You do not have permission to mint API keys billed to this organization');
      }
    }

    // The admin paid-only switch, after the org check so an unauthorized caller learns nothing
    // about an org's plan. Without paid standing only a non-spending MCP key passes. The same
    // gate re-runs on every use of the key (apiKeyAuth).
    await assertApiKeyMintAllowed(
      req.user,
      organizationId ? { billingOwnerType: CreditHolderType.Organization, organizationId } : undefined,
      { scopes: requestedScopes, explicitScopeOnly: explicitScopeOnly === true, exposureCeiling },
      req
    );

    // Embed keys: apply the host-aware origin screen here (needs the runtime app
    // host). The service re-validates format/dedup/cap and enforces the agentId
    // binding. Pass the normalized list downstream.
    const isEmbedKey = Array.isArray(scopes) && scopes.includes(ApiKeyScope.EMBED_CHAT);
    const hasEmbedFields =
      agentId !== undefined || allowedOrigins !== undefined || branding !== undefined || spendCap !== undefined;
    let embedOrigins = allowedOrigins;
    if (isEmbedKey) {
      const originsCheck = validateEmbedKeyOrigins(allowedOrigins);
      if (!originsCheck.ok) {
        throw new BadRequestError(originsCheck.error);
      }
      embedOrigins = originsCheck.value;
    }
    // Branding format screen (hex color, https logo, caps); the service
    // re-validates with the same shared schema. The whitelabel write gate then
    // neutralizes an unentitled hideBranding elevation against the new key's
    // billing owner (same rule as the authoritative read gate) - so an admin
    // minting an org-billed key cannot persist a `true` the org's plan does not
    // earn.
    const brandingCheck = validateEmbedBranding(branding);
    if (!brandingCheck.ok) {
      throw new BadRequestError(brandingCheck.error);
    }
    const brandingOwner: EmbedKeyOwnerRef = organizationId
      ? { userId, billingOwnerType: CreditHolderType.Organization, organizationId }
      : { userId, billingOwnerType: CreditHolderType.User };
    const screenedBranding = await gateEmbedBrandingWrite(brandingOwner, brandingCheck.value);
    // Org-billed keys are not trust-gated, so skip the subscription reads the assessment may cost.
    const trust = organizationId ? undefined : (await resolveApiKeyTrust(req.user, req)).assessment;

    const newApiKey = await userApiKeyService.createUserApiKey(
      userId,
      {
        name,
        scopes: scopes as any, // Type conversion handled in service
        expiresAt: expiresAt ? new Date(expiresAt) : undefined,
        rateLimit,
        metadata: {
          clientIP: req.ip,
          userAgent: req.headers['user-agent'],
          createdFrom: 'dashboard' as const,
        },
        // Forward embed fields whenever present - not only for embed keys - so the
        // service's coherence invariant rejects a non-embed key that carries them
        // (fail loud) instead of silently dropping them.
        ...(isEmbedKey || hasEmbedFields
          ? { agentId, allowedOrigins: embedOrigins, branding: screenedBranding, spendCap }
          : {}),
        ...(explicitScopeOnly !== undefined || exposureCeiling !== undefined
          ? { explicitScopeOnly, exposureCeiling }
          : {}),
        ...(organizationId
          ? { organizationId, billingOwnerType: CreditHolderType.Organization }
          : { billingOwnerType: CreditHolderType.User }),
      },
      {
        db: {
          userApiKeys: userApiKeyRepository,
          agents: agentRepository,
        },
        callerScopes: req.apiKeyInfo ? (req.apiKeyInfo.scopes ?? []) : undefined,
        callerExpiresAt: req.apiKeyInfo?.expiresAt,
        isKnownScope: isKnownApiKeyScope,
        trust,
      }
    );
    // A key minted soon after signup is one of the risk signals, so rescore now rather than wait.
    await refreshSignupRiskScore(userId, req.logger);
    await requestRiskEvidenceRefresh(userId, 'api_key_created', req.logger);

    await logEventSafe(
      {
        userId,
        type: UserApiKeyEvents.CREATED,
        metadata: {
          keyId: newApiKey.id,
          name: newApiKey.name,
          scopes: newApiKey.scopes,
          expiresAt: newApiKey.expiresAt?.toISOString(),
          createdFrom: 'dashboard',
          billingOwnerType: newApiKey.billingOwnerType,
          organizationId: newApiKey.organizationId,
        },
      },
      { ability: req.ability },
      req.logger
    );

    return res.status(201).json(newApiKey);
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
