import {
  API_KEY_EXPOSURE_CEILINGS,
  API_KEY_USER_CAP_ERROR_CODE,
  type ApiKeyExposureCeiling,
  ApiKeyBillingOwnerType,
  ApiKeyScope,
  ApiKeyScopeValue,
  ApiKeyStatus,
  CONFINED_API_KEY_SCOPES,
  CONFINED_API_KEY_SCOPE_FAMILIES,
  CreditHolderType,
  EmbedBrandingSchema,
  EmbedOriginsSchema,
  IAgentRepository,
  IEmbedBranding,
  isAgentOwnedByEmbedKey,
  IUserApiKeyDocument,
  isBuiltInApiKeyScope,
  isMintableConfinedScopeSet,
  MCP_API_KEY_DEFAULT_TTL_DAYS,
  MCP_API_KEY_RATE_LIMIT_DEFAULTS,
  MCP_API_KEY_SCOPES,
  isWellFormedApiKeyScope,
  IUserApiKeyRepository,
  OrgApiKeyGrant,
  OrgApiKeyGrantsSchema,
  PAYER_STANDINGS,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  type PayerStanding,
  secureParameters,
  BadRequestError,
  ForbiddenError,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { encryptAtRest } from '@bike4mind/utils/security';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { KEY_PREFIX_LENGTH } from './constants';
import { API_KEY_RATE_LIMIT_DEFAULTS, apiKeyRateLimitSchema } from './rateLimit';
import { assertNoScopeEscalation } from './assertNoScopeEscalation';
import { generateCallbackSigningSecret } from './callbackSigningSecret';
import { computeKeyDigest } from './keyDigest';
import { ApiKeyTrustAssessment, apiKeyTrustRequiredError, untrustedOwnerMayMint } from './trust';

// Sanity ceiling for a per-embed-key spend cap, in whole credits - a guard against
// fat-finger/overflow values, not a product limit. Shared with the spend-cap update
// path (setEmbedKeySpendCap).
export const EMBED_SPEND_CAP_MAX_CREDITS = 100_000_000;

export { API_KEY_USER_CAP_ERROR_CODE } from '@bike4mind/common';

export const MAX_ACTIVE_KEYS_PER_USER = 10;
export const MAX_ACTIVE_KEYS_PER_ORG = MAX_ACTIVE_KEYS_PER_USER;
/** Live federated-exchange keys per user, i.e. distinct relying-party apps in use at once. */
export const MAX_ACTIVE_EXCHANGE_KEYS_PER_USER = 25;
/** Longest lifetime of a federated-exchange key, measured from mint time. */
export const MAX_EXCHANGE_KEY_TTL_MS = 15 * 60 * 1000;

const scopeListSchema = (isKnownScope: (value: string) => boolean) =>
  z
    .array(
      z.custom<ApiKeyScopeValue>(value => isWellFormedApiKeyScope(value) && isKnownScope(value), {
        message: 'Unknown API key scope',
      })
    )
    .min(1);

const createUserApiKeySchema = z.object({
  name: z.string().min(1).max(100),
  scopes: scopeListSchema(isBuiltInApiKeyScope),
  expiresAt: z.date().optional(),
  // Embed key (epic #41). `allowedOrigins` reuses the common schema (dedup + cap;
  // each entry must be an already-normalized exact https origin). Host-aware
  // first-party rejection lives at the mint route, which has the runtime host.
  // `.min(1)`: an empty-string agentId is never meaningful and must not slip past
  // the coherence guard below (which the route mirrors via `!== undefined`).
  agentId: z.string().min(1).optional(),
  allowedOrigins: EmbedOriginsSchema.optional(),
  branding: EmbedBrandingSchema.optional(),
  // Spend settles in whole credits, so a fractional cap has no resolution.
  // `.positive()` rejects a 0 cap at mint (a dead-on-arrival key), but enforcement
  // still honors a stored 0 as a real cap.
  spendCap: z.number().int().positive().max(EMBED_SPEND_CAP_MAX_CREDITS).optional(),
  // Bounds live in ./rateLimit so mint and update can never accept different values.
  rateLimit: apiKeyRateLimitSchema.optional(),
  metadata: z.object({
    clientIP: z.string().optional(),
    userAgent: z.string().optional(),
    createdFrom: z.enum(['dashboard', 'cli', 'api', 'bridge', 'overwatch-admin', 'oauth-exchange']),
    createdByUserId: z.string().optional(),
    // Tags a key minted by the federated AI-token exchange to its (user, client) pair.
    oauthClientId: z.string().optional(),
    payerStanding: z.enum(PAYER_STANDINGS).optional(),
  }),
  productId: z.string().optional(),
  productName: z.string().optional(),
  // Billing target. Organization keys route usage to `organizationId`'s credit
  // pool. Authorization (is the caller allowed to mint for this org?) is enforced
  // by the route; the service only enforces the field-shape invariant below.
  billingOwnerType: z.enum(CreditHolderType).optional(),
  organizationId: z.string().optional(),
  // Manage-but-not-member session admission (see pages/api/v1/sessions/index.ts): the lakes this
  // key may bind a session to. No existence/manage check at THIS layer - session-create
  // independently re-verifies the ACTING user's live manage rights against the lake on every
  // request, so a stale or made-up id reaching the document is inert, never a privilege. That is
  // why this schema stays a shape check; it is not a statement that no caller should screen. The
  // admin mint route (pages/api/admin/users/[userId]/generate-api-key.ts) does screen, and must
  // keep doing so: an id the target cannot manage is a binding that narrows nothing, which is the
  // only thing the field is for. No new ApiKeyScope: the widening is bound to specific lake ids
  // rather than gated by a scope.
  preauthorizedLakeIds: z.array(z.string().min(1)).max(25).optional(),
  // Org-owned key (IUserApiKey.orgOwned): held by the org's service account, never a member.
  orgOwned: z.object({ createdByUserId: z.string().min(1), grants: OrgApiKeyGrantsSchema.optional() }).optional(),
  // MCP key (IUserApiKey.explicitScopeOnly). `literal(true)`: the flag is chosen to be set, never to be false.
  explicitScopeOnly: z.literal(true).optional(),
  exposureCeiling: z.enum(API_KEY_EXPOSURE_CEILINGS).optional(),
});

type MintUserApiKeyParameters = z.infer<typeof createUserApiKeySchema>;

/** Parameters for the shared mint path; 'oauth-exchange' keys only come from createExchangeUserApiKey. */
export type CreateUserApiKeyParameters = Omit<MintUserApiKeyParameters, 'metadata'> & {
  metadata: Omit<MintUserApiKeyParameters['metadata'], 'createdFrom'> & {
    createdFrom: Exclude<MintUserApiKeyParameters['metadata']['createdFrom'], 'oauth-exchange'>;
  };
};

/** Parameters for the federated AI-token exchange mint; createdFrom is fixed by the entry point. */
export type CreateExchangeUserApiKeyParameters = Omit<
  MintUserApiKeyParameters,
  'metadata' | 'expiresAt' | 'orgOwned' | 'explicitScopeOnly' | 'exposureCeiling'
> & {
  expiresAt: Date;
  metadata: { clientIP?: string; userAgent?: string; oauthClientId: string; payerStanding?: PayerStanding };
};

interface CreateUserApiKeyAdapters {
  db: {
    userApiKeys: IUserApiKeyRepository;
    /**
     * Needed so an `embed:chat` mint can verify the agent it binds. REQUIRED: an embed key
     * ships in public HTML, so the ownership check must never be skippable. Typing it
     * optional-but-throwing let an out-of-repo @bike4mind/services consumer compile clean and
     * break at runtime, so the requirement is enforced at compile time. The runtime guard
     * below stays as defense in depth against a caller that bypasses the type.
     */
    agents: Pick<IAgentRepository, 'findById'>;
  };
  systemUserId?: string;
  /**
   * Scopes of the API key making the request, when the caller authenticated with one.
   * Undefined for a browser/JWT caller. Same no-escalation contract as rotate
   * (see rotate.ts): a key may only mint scopes it literally holds.
   */
  callerScopes?: ApiKeyScopeValue[];
  /**
   * Whether a scope value is offered by this deployment: the app's merged built-in and contributed
   * catalog. Absent -> built-in scopes only, so a caller that never loads contributions cannot mint one.
   */
  isKnownScope?: (value: string) => boolean;
  /** Expiry of the calling API key, when it has one. A key may not mint a child that outlives it. */
  callerExpiresAt?: Date;
  /**
   * The owner's standing with the API key trust gate (trust.ts). Ignored for the system user,
   * org-billed keys and the exchange pool; every other mint without one fails closed, so a
   * creation path that forgot it cannot silently mint for an untrusted account. Optional only so
   * system-user callers that predate the gate keep compiling.
   */
  trust?: ApiKeyTrustAssessment;
}

export interface CreateUserApiKeyResult {
  id: string;
  name: string;
  keyPrefix: string;
  key: string; // Only returned once during creation
  /** Signs this key's generation completion callbacks. Only returned once, like `key`. */
  callbackSigningSecret: string;
  scopes: ApiKeyScopeValue[];
  status: ApiKeyStatus;
  expiresAt?: Date;
  rateLimit: {
    requestsPerMinute: number;
    requestsPerDay: number;
  };
  metadata: {
    clientIP?: string;
    userAgent?: string;
    createdFrom: 'dashboard' | 'cli' | 'api' | 'bridge' | 'overwatch-admin' | 'oauth-exchange';
    createdByUserId?: string;
    oauthClientId?: string;
    payerStanding?: PayerStanding;
  };
  productId?: string;
  productName?: string;
  billingOwnerType?: ApiKeyBillingOwnerType;
  organizationId?: string;
  agentId?: string;
  allowedOrigins?: string[];
  branding?: IEmbedBranding;
  spendCap?: number;
  preauthorizedLakeIds?: string[];
  orgOwned?: { createdByUserId: string; grants?: OrgApiKeyGrant[] };
  explicitScopeOnly?: boolean;
  exposureCeiling?: ApiKeyExposureCeiling;
  createdAt: Date;
}

/**
 * Generate a secure API key with the format: b4m_live_[32_random_chars]
 */
function generateApiKey(): { key: string; keyPrefix: string; keyDigest: string } {
  const randomPart = randomBytes(16).toString('hex'); // 32 chars
  const key = `b4m_live_${randomPart}`;
  const keyPrefix = key.substring(0, KEY_PREFIX_LENGTH);
  const keyDigest = computeKeyDigest(key);

  return { key, keyPrefix, keyDigest };
}

/** Mints a key through the shared path (dashboard, API, CLI, bridge, admin); never the exchange pool. */
export const createUserApiKey = async (
  userId: string,
  parameters: CreateUserApiKeyParameters,
  adapters: CreateUserApiKeyAdapters
): Promise<CreateUserApiKeyResult> => {
  if ((parameters.metadata?.createdFrom as string) === 'oauth-exchange') {
    throw new BadRequestError('oauth-exchange keys are minted only by the AI-token exchange');
  }
  return mintUserApiKey(userId, parameters, adapters);
};

/** Mints a short-lived key into the federated-exchange pool, tagged to one relying party. */
export const createExchangeUserApiKey = async (
  userId: string,
  parameters: CreateExchangeUserApiKeyParameters,
  adapters: CreateUserApiKeyAdapters
): Promise<CreateUserApiKeyResult> =>
  mintUserApiKey(
    userId,
    { ...parameters, metadata: { ...parameters.metadata, createdFrom: 'oauth-exchange' } },
    adapters
  );

const mcpDefaultExpiry = () => new Date(Date.now() + MCP_API_KEY_DEFAULT_TTL_DAYS * 24 * 60 * 60 * 1000);

const mintUserApiKey = async (
  userId: string,
  parameters: MintUserApiKeyParameters,
  adapters: CreateUserApiKeyAdapters
): Promise<CreateUserApiKeyResult> => {
  const { db, systemUserId } = adapters;
  if (userId === PLATFORM_LAKES_SYSTEM_USER_ID) {
    throw new ForbiddenError('The platform lakes system user cannot hold an API key');
  }
  const schema = adapters.isKnownScope
    ? createUserApiKeySchema.extend({ scopes: scopeListSchema(adapters.isKnownScope) })
    : createUserApiKeySchema;
  const params = secureParameters(parameters, schema);

  // No escalation by minting: otherwise a leaked narrow key bootstraps a broad one for
  // the same owner.
  assertNoScopeEscalation(
    adapters.callerScopes,
    params.scopes,
    'Cannot create a key with scopes the calling key does not have'
  );

  // Same containment rule, applied to time: a key may not mint a child that
  // outlives it. A caller key with no expiry sets no bound (and a JWT caller,
  // which has no callerExpiresAt at all, is unaffected).
  if (adapters.callerExpiresAt && (!params.expiresAt || params.expiresAt > adapters.callerExpiresAt)) {
    throw new ForbiddenError('Cannot create a key that outlives the calling key');
  }

  // An MCP key is confined to routes naming a scope it holds, so what it may hold is an allowlist. Only a human
  // session sets the ceiling or the flag (a key minting a key would widen its own reach), and a key that
  // never expires would outlive every review, so one is given the default lifetime.
  const explicitScopeOnly = params.explicitScopeOnly === true;
  if (!explicitScopeOnly && params.exposureCeiling !== undefined) {
    throw new BadRequestError('exposureCeiling requires an MCP key (explicitScopeOnly)');
  }
  if (explicitScopeOnly) {
    if (params.organizationId !== undefined || params.billingOwnerType === CreditHolderType.Organization) {
      throw new BadRequestError('An MCP key must use personal billing');
    }
    if (adapters.callerScopes) {
      throw new ForbiddenError('An MCP key can only be created from a signed-in session');
    }
    if (params.orgOwned || params.productId !== undefined || params.agentId !== undefined) {
      throw new BadRequestError('An MCP key cannot be org-owned, product-bound or agent-bound');
    }
    const allowed = MCP_API_KEY_SCOPES as readonly string[];
    const disallowed = params.scopes.filter(scope => !allowed.includes(scope));
    if (disallowed.length > 0) {
      throw new BadRequestError(
        `An MCP key cannot hold ${disallowed.join(', ')}; it may hold only ${MCP_API_KEY_SCOPES.join(', ')}`
      );
    }
  }
  const exposureCeiling = explicitScopeOnly ? (params.exposureCeiling ?? 'private') : undefined;
  const expiresAt = params.expiresAt ?? (explicitScopeOnly ? mcpDefaultExpiry() : undefined);

  // OVERWATCH_INGEST_WRITE requires a productId
  if (params.scopes.includes(ApiKeyScope.OVERWATCH_INGEST_WRITE) && !params.productId) {
    throw new BadRequestError('productId is required for overwatch-ingest:write scope');
  }

  // A confined scope authorizes exactly one dedicated flow (embed widget, Overwatch
  // ingest, bridge pairing), so a key carrying one must carry nothing else: the runtime
  // gate (decideScopeGate) confines such a key anyway, so any extra scope buys nothing
  // but risk. Checked before the embed-specific rules below so a mixed request like
  // ['embed:chat','notebooks:read'] reports this real reason, not a downstream missing
  // agentId. Same constant the runtime gate reads, so mint and runtime state one rule.
  // The one exception is a family of confined scopes that serve one flow (CONFINED_API_KEY_SCOPE_FAMILIES), and
  // on an exchange key, which the gate confines whatever it holds, the functions scopes beside the chat ones.
  const isExchangeKey = params.metadata.createdFrom === 'oauth-exchange';
  if (!isMintableConfinedScopeSet(params.scopes, { exchangeKey: isExchangeKey, explicitScopeOnly })) {
    throw new BadRequestError(
      `A confined scope (${CONFINED_API_KEY_SCOPES.join(', ')}) must be the only scope on a key, except ${CONFINED_API_KEY_SCOPE_FAMILIES.map(family => family.join(' with ')).join('; ')}`
    );
  }

  // Embed key invariants: an embed:chat key is always bound to one agent, and the
  // embed-only fields are meaningless without the scope (mirrors the OVERWATCH check).
  const isEmbedKey = params.scopes.includes(ApiKeyScope.EMBED_CHAT);
  if (isEmbedKey && !params.agentId) {
    throw new BadRequestError('agentId is required for embed:chat scope');
  }
  // Embed keys bill a bounded Organization pool, never a user's. Enforce the org
  // pairing at mint so an incoherent key is never created (e.g. a forged/scripted
  // request bypassing the admin UI). Must match assertEmbedCredential in
  // packages/server-utils/src/cli/auth.ts, which rejects a non-org-owned embed key at serve/session.
  if (isEmbedKey && (params.billingOwnerType !== CreditHolderType.Organization || !params.organizationId)) {
    throw new BadRequestError(
      'embed:chat scope requires organization billing (billingOwnerType Organization with an organizationId)'
    );
  }
  // Bind-time ownership: the agent must belong to the org this key bills or to the
  // minter. Previously deferred to the runtime consumer, which left a key bindable
  // to another tenant's agent and that agent's name readable through embed/serve.
  // Enforced here so an incoherent key is never persisted; the runtime checks stay,
  // since a bound agent can change hands after the mint.
  if (isEmbedKey && params.agentId) {
    // Fail closed: the type requires `agents`, so this only fires for a caller that bypassed
    // the type. The ownership check must never be skipped on the one key class shipped in public HTML.
    if (!db.agents) {
      throw new BadRequestError('agents adapter is required to mint an embed:chat key');
    }
    const agent = await db.agents.findById(params.agentId);
    if (!agent || !isAgentOwnedByEmbedKey(agent, { organizationId: params.organizationId, userId })) {
      throw new BadRequestError('agentId must reference an agent owned by the billing organization or the minter');
    }
  }

  if (
    !isEmbedKey &&
    (params.agentId !== undefined ||
      params.allowedOrigins !== undefined ||
      params.branding !== undefined ||
      params.spendCap !== undefined)
  ) {
    throw new BadRequestError('agentId, allowedOrigins, branding, and spendCap require the embed:chat scope');
  }

  // Billing-target invariant: Organization iff organizationId is set. Keys bill a
  // user or an org, never an agent. The route is responsible for verifying the
  // caller may mint against this org; here we only guarantee a coherent record.
  if (params.billingOwnerType === CreditHolderType.Agent) {
    throw new BadRequestError('API keys cannot be billed to an agent');
  }
  const billsOrg = params.billingOwnerType === CreditHolderType.Organization;
  if (billsOrg !== !!params.organizationId) {
    throw new BadRequestError('organizationId must be set exactly when billingOwnerType is Organization');
  }
  if (params.orgOwned && !billsOrg) {
    throw new BadRequestError('An org-owned key must bill its organization');
  }

  // Per-product cap: max 20 active keys (counts ACTIVE + RATE_LIMITED)
  if (params.productId) {
    const productActiveCount = await db.userApiKeys.countActiveByProductId(params.productId);
    if (productActiveCount >= 20) {
      throw new BadRequestError('Maximum 20 active ingest keys allowed per product');
    }
  }

  // Exchange keys sit outside the standard cap only because they are short-lived and
  // tagged to one relying party (pages/api/oauth/ai-token.ts keeps one per (user, client)).
  // Refuse one that is neither, so the separate pool can't mint an unbounded long-lived key.
  if (isExchangeKey && (!params.expiresAt || !params.metadata.oauthClientId)) {
    throw new BadRequestError('An oauth-exchange key requires expiresAt and metadata.oauthClientId');
  }
  if (isExchangeKey && params.expiresAt && params.expiresAt.getTime() - Date.now() > MAX_EXCHANGE_KEY_TTL_MS) {
    throw new BadRequestError(
      `An oauth-exchange key may not expire more than ${MAX_EXCHANGE_KEY_TTL_MS / 60_000} minutes from now`
    );
  }

  // Per-user caps, one per ApiKeyCapPool: 10 standard keys, and a separate ceiling on
  // concurrently authorized federated apps so they never crowd out the user's own keys.
  // Skip only for the shared system user - keyed on userId === systemUserId (NOT on
  // scope) to prevent rogue-admin bypass.
  const isSystemUser = systemUserId && userId === systemUserId;
  const untrusted = isSystemUser || isExchangeKey || billsOrg ? null : untrustedAssessment(adapters.trust);
  // Refuse up front when there is no allowance at all; createIfUnderCap enforces the count atomically.
  if (untrusted && !untrustedOwnerMayMint(untrusted, 0)) {
    throw apiKeyTrustRequiredError(untrusted);
  }
  // An untrusted owner's allowance counts personal keys only: org-billed keys are not trust-limited.
  const pool = isExchangeKey ? 'oauth-exchange' : untrusted ? 'personal' : 'standard';
  const cap = isExchangeKey
    ? MAX_ACTIVE_EXCHANGE_KEYS_PER_USER
    : untrusted && untrusted.reason !== 'email_unverified'
      ? Math.min(untrusted.maxActiveKeys, MAX_ACTIVE_KEYS_PER_USER)
      : MAX_ACTIVE_KEYS_PER_USER;

  const { key, keyPrefix, keyDigest } = generateApiKey();
  const callbackSigningSecret = generateCallbackSigningSecret();

  const rateLimitDefaults = explicitScopeOnly ? MCP_API_KEY_RATE_LIMIT_DEFAULTS : API_KEY_RATE_LIMIT_DEFAULTS;
  const rateLimit = {
    requestsPerMinute: params.rateLimit?.requestsPerMinute ?? rateLimitDefaults.requestsPerMinute,
    requestsPerDay: params.rateLimit?.requestsPerDay ?? rateLimitDefaults.requestsPerDay,
  };

  const docToCreate = {
    userId,
    name: params.name,
    keyDigest,
    keyPrefix,
    callbackSigningSecret: encryptAtRest(callbackSigningSecret),
    callbackSigningSecretCreatedAt: new Date(),
    scopes: params.scopes,
    status: ApiKeyStatus.ACTIVE,
    expiresAt,
    rateLimit,
    usage: {
      totalRequests: 0,
      totalTokens: 0,
      requestsToday: 0,
      requestsThisMinute: 0,
    },
    metadata: params.metadata,
    productId: params.productId,
    productName: params.productName,
    // cast: Agent is rejected above; only User/Organization reach here
    billingOwnerType: (params.billingOwnerType ?? CreditHolderType.User) as ApiKeyBillingOwnerType,
    organizationId: params.organizationId,
    agentId: params.agentId,
    allowedOrigins: params.allowedOrigins,
    branding: params.branding,
    spendCap: params.spendCap,
    preauthorizedLakeIds: params.preauthorizedLakeIds,
    orgOwned: params.orgOwned,
    ...(explicitScopeOnly ? { explicitScopeOnly, exposureCeiling } : {}),
  };

  let apiKeyDocument: IUserApiKeyDocument;
  if (isSystemUser) {
    apiKeyDocument = await db.userApiKeys.create(docToCreate);
  } else {
    const result = await db.userApiKeys.createIfUnderCap(docToCreate, cap, pool);
    if (result === 'at_cap') {
      if (untrusted) throw apiKeyTrustRequiredError(untrusted);
      // Org-owned keys all live on the org's one service account, so its per-user cap is a per-org cap.
      const message = isExchangeKey
        ? `Maximum ${MAX_ACTIVE_EXCHANGE_KEYS_PER_USER} concurrently authorized federated apps allowed per user`
        : params.orgOwned
          ? `Maximum ${MAX_ACTIVE_KEYS_PER_ORG} active API keys allowed per organization`
          : `Maximum ${MAX_ACTIVE_KEYS_PER_USER} active API keys allowed per user`;
      throw new BadRequestError(message, { errorCode: API_KEY_USER_CAP_ERROR_CODE });
    }
    apiKeyDocument = result;
  }

  // Count committed mints from every surface, without inheriting request identity or secrets.
  // Rotation keeps the same record and is deliberately not a creation event.
  // The message must stay exact: the apiKeyCreationsFilter metric filter in infra/signupAlarms.ts matches it.
  // Metadata is the owner id and mint source only, never email, IP or key material.
  try {
    new Logger({ logInJson: true, prettyPrint: false, minLevel: 'info' }).info(
      { userId, createdFrom: params.metadata.createdFrom },
      'user-api-key-created'
    );
  } catch {
    // A metric output failure must not turn a successfully minted key into a failed request.
  }

  return {
    id: apiKeyDocument.id,
    name: apiKeyDocument.name,
    keyPrefix: apiKeyDocument.keyPrefix,
    key, // This is the only time the raw key is returned
    callbackSigningSecret,
    scopes: apiKeyDocument.scopes,
    status: apiKeyDocument.status,
    expiresAt: apiKeyDocument.expiresAt,
    rateLimit: apiKeyDocument.rateLimit,
    metadata: apiKeyDocument.metadata,
    productId: apiKeyDocument.productId,
    productName: apiKeyDocument.productName,
    billingOwnerType: apiKeyDocument.billingOwnerType,
    organizationId: apiKeyDocument.organizationId,
    agentId: apiKeyDocument.agentId,
    allowedOrigins: apiKeyDocument.allowedOrigins,
    branding: apiKeyDocument.branding,
    spendCap: apiKeyDocument.spendCap,
    preauthorizedLakeIds: apiKeyDocument.preauthorizedLakeIds,
    orgOwned: apiKeyDocument.orgOwned,
    explicitScopeOnly: apiKeyDocument.explicitScopeOnly,
    exposureCeiling: apiKeyDocument.exposureCeiling,
    createdAt: apiKeyDocument.createdAt,
  };
};

/** Narrows the caller's assessment to the untrusted case; fails closed when a JS caller omitted it. */
const untrustedAssessment = (trust: ApiKeyTrustAssessment | undefined) => {
  if (!trust) throw new Error('createUserApiKey requires a trust assessment');
  return trust.status === 'untrusted' ? trust : null;
};
