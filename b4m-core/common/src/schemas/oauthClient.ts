import { z } from 'zod';
import {
  API_KEY_RATE_LIMIT_MAX_PER_MINUTE,
  API_KEY_RATE_LIMIT_MAX_PER_DAY,
  type IUserApiKeyRateLimit,
} from '../types/entities/UserApiKeyTypes';

export const oauthClientRateLimitSchema = z
  .object({
    requestsPerMinute: z.number().int().min(1).max(API_KEY_RATE_LIMIT_MAX_PER_MINUTE),
    requestsPerDay: z.number().int().min(1).max(API_KEY_RATE_LIMIT_MAX_PER_DAY),
  })
  .strict();

/** Bounds mirror the apiKeyUntrusted* admin settings; 0 means no limit of that kind, except requestsPerMinute. */
export const oauthClientUnpaidAccountLimitsSchema = z
  .object({
    requestsPerMinute: z.number().int().min(1).max(10000),
    requestsPerDay: z.number().int().min(0).max(1000000),
    tokensPerMinute: z.number().int().min(0).max(100000000),
    maxConcurrent: z.number().int().min(0).max(1000),
  })
  .strict();

export type OAuthClientUnpaidAccountLimits = z.infer<typeof oauthClientUnpaidAccountLimitsSchema>;

/**
 * `mcp-connector` is an MCP host signing in to the hosted MCP endpoint: it gets resource-bound opaque tokens, never a
 * session or an id_token. It is set by the connector registration paths (a Client ID Metadata Document today), never
 * by the admin create form, which offers {@link OAUTH_ADMIN_CLIENT_TYPES}.
 */
export const OAUTH_CLIENT_TYPES = ['first-party', 'relying-party', 'mcp-connector'] as const;
export type OAuthClientType = (typeof OAUTH_CLIENT_TYPES)[number];
export const OAUTH_ADMIN_CLIENT_TYPES = ['first-party', 'relying-party'] as const satisfies readonly OAuthClientType[];

export const OAUTH_FEDERATED_SUBJECT_SOURCES = ['identities', 'sub'] as const;

/**
 * Redirect URIs are exact-match strings at /api/oauth/code and /api/oauth/token, which accept any
 * absolute URL. Registration narrows that to https (http only for loopback hosts) so a
 * `javascript:`/`data:` URI can never be a redirect target, and forbids a fragment (RFC 6749 3.1.2)
 * and embedded credentials.
 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

const redirectUriBaseSchema = z
  .string()
  .trim()
  .min(1, 'Redirect URI is required')
  .max(2048, 'Redirect URI is too long');

export const oauthRedirectUriSchema = redirectUriBaseSchema
  .refine(value => {
    try {
      const url = new URL(value);
      if (!url.hostname) return false;
      return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname));
    } catch {
      return false;
    }
  }, 'Redirect URI must be an absolute https URL (http is allowed only for localhost)')
  .refine(value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password;
    } catch {
      return true;
    }
  }, 'Redirect URI must not contain credentials')
  .refine(value => !value.includes('#'), 'Redirect URI must not contain a fragment')
  // new URL() strips tabs/newlines, so the parsed host can look fine while the stored string never exact-matches.
  .refine(value => !/\s/.test(value), 'Redirect URI must not contain whitespace');

const httpsUrlSchema = z
  .string()
  .trim()
  .refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !!url.hostname;
    } catch {
      return false;
    }
  }, 'Must be an absolute https URL');

/**
 * Raw federated trust config as an operator enters it. `resolveOAuthFederatedIdp` applies the
 * shape rules, because the `sub` shape's default audience is the client_id, which only exists
 * once the client is being created.
 */
export const oauthFederatedIdpInputSchema = z.object({
  issuer: httpsUrlSchema.optional(),
  audience: z.string().trim().min(1).optional(),
  providerName: z.string().trim().min(1).optional(),
  jwksUri: httpsUrlSchema.optional(),
  subjectSource: z.enum(OAUTH_FEDERATED_SUBJECT_SOURCES).optional(),
});

export type OAuthFederatedIdpInput = z.infer<typeof oauthFederatedIdpInputSchema>;

/** Mirrors IOAuthClientFederatedIdp in packages/database (OAuthClientModel.ts). */
export interface OAuthFederatedIdpConfig {
  issuer: string;
  audience: string;
  jwksUri?: string;
  providerName?: string;
  subjectSource?: 'identities' | 'sub';
}

/**
 * Turns operator input into the stored trust config, or undefined for an ordinary client. Two
 * shapes (see OAuthClientModel.ts): `sub` needs issuer + an explicit jwksUri and defaults the
 * audience to the client_id; the default `identities` shape needs issuer, audience and
 * providerName together. Returns undefined only when no federated input was given at all; a
 * supplied object is federation intent, so a missing piece throws an Error naming it.
 */
export function resolveOAuthFederatedIdp(
  input: OAuthFederatedIdpInput | undefined,
  clientId: string
): OAuthFederatedIdpConfig | undefined {
  if (!input) return undefined;
  const { issuer, audience, providerName, jwksUri, subjectSource } = input;

  if (subjectSource === 'sub') {
    if (!issuer) throw new Error("Federated subject source 'sub' requires an issuer");
    if (!jwksUri) {
      throw new Error(
        "Federated subject source 'sub' requires an explicit JWKS URI: B4M publishes its JWKS at " +
          '<issuer>/api/oauth/jwks, and the derived /.well-known/jwks.json default would 404'
      );
    }
    return { issuer, audience: audience || clientId, jwksUri, subjectSource };
  }

  if (!issuer || !audience || !providerName) {
    throw new Error('A federated client requires issuer, audience, and provider name together');
  }

  // subjectSource stays absent here: absent already means 'identities' for every stored client.
  return { issuer, audience, providerName, ...(jwksUri ? { jwksUri } : {}) };
}

const redirectUrisList = <T extends z.ZodType<string>>(item: T) =>
  z
    .array(item)
    .min(1, 'At least one redirect URI is required')
    .max(20, 'Too many redirect URIs')
    .refine(uris => new Set(uris).size === uris.length, 'Redirect URIs must be unique');

const redirectUrisSchema = redirectUrisList(oauthRedirectUriSchema);

// RP-Initiated Logout targets: same per-URI rules as redirectUris, but a client may register none.
export const postLogoutRedirectUrisSchema = z
  .array(oauthRedirectUriSchema)
  .max(20, 'Too many post-logout redirect URIs')
  .refine(uris => new Set(uris).size === uris.length, 'Post-logout redirect URIs must be unique');

// Update keeps URIs a legacy client already stores, so only the shape is checked here;
// updateOAuthClient applies oauthRedirectUriSchema to the newly-added ones.
const storedRedirectUriSchema = redirectUriBaseSchema;

/**
 * Create payload. `clientType` defaults to the non-privileged relying-party class; first-party is
 * an explicit opt-in (same rule as resolveClientType in seed-oauth-client.ts).
 */
export const createOAuthClientSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(100, 'Name is too long'),
    redirectUris: redirectUrisSchema,
    postLogoutRedirectUris: postLogoutRedirectUrisSchema.optional(),
    clientType: z.enum(OAUTH_ADMIN_CLIENT_TYPES).default('relying-party'),
    federatedIdp: oauthFederatedIdpInputSchema.optional(),
    rateLimit: oauthClientRateLimitSchema.optional(),
    unpaidAccountLimits: oauthClientUnpaidAccountLimitsSchema.optional(),
    unpaidAccountsAllowed: z.boolean().optional(),
  })
  .strict()
  .refine(data => !data.rateLimit || !!data.federatedIdp, 'A rate-limit profile requires a federated client');

// Update keeps scopes a legacy client already stores, so only the shape is checked here;
// updateOAuthClient checks newly-added scopes against OAUTH_CLIENT_SCOPES.
const allowedScopesSchema = z
  .array(z.string().trim().min(1).max(100))
  .max(20, 'Too many scopes')
  .refine(scopes => new Set(scopes).size === scopes.length, 'Scopes must be unique')
  .refine(scopes => scopes.includes('openid'), "Scopes must include 'openid'");

/** An Overwatch product id, as every Overwatch event names its product. */
export const oauthOverwatchProductIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use lower-case letters, digits, - and _');

/** Update payload: name, type and auth method are fixed at registration. `federatedIdp: null` removes the trust config.
 * `expectedUpdatedAt` (the updatedAt the admin loaded) makes the write conflict if the client changed since. */
export const updateOAuthClientSchema = z
  .object({
    redirectUris: redirectUrisList(storedRedirectUriSchema).optional(),
    postLogoutRedirectUris: postLogoutRedirectUrisSchema.optional(),
    isActive: z.boolean().optional(),
    allowedScopes: allowedScopesSchema.optional(),
    federatedIdp: oauthFederatedIdpInputSchema.nullable().optional(),
    rateLimit: oauthClientRateLimitSchema.nullable().optional(),
    unpaidAccountLimits: oauthClientUnpaidAccountLimitsSchema.nullable().optional(),
    unpaidAccountsAllowed: z.boolean().optional(),
    // null removes it: the client's new sign-ups stop being credited to a product.
    overwatchProductId: oauthOverwatchProductIdSchema.nullable().optional(),
    expectedUpdatedAt: z.string().datetime().nullable().optional(),
  })
  .strict()
  .refine(
    ({ expectedUpdatedAt: _guard, ...fields }) => Object.values(fields).some(v => v !== undefined),
    'Nothing to update'
  );

export type CreateOAuthClientInput = z.input<typeof createOAuthClientSchema>;
export type UpdateOAuthClientInput = z.infer<typeof updateOAuthClientSchema>;

/** What the admin API returns for a client. Never carries the secret or its hash. */
export interface OAuthClientView {
  id: string;
  clientId: string;
  name: string;
  clientType: OAuthClientType;
  tokenEndpointAuthMethod: 'none' | 'client_secret_post';
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  allowedScopes: string[];
  isActive: boolean;
  federatedIdp?: OAuthFederatedIdpConfig;
  rateLimit?: IUserApiKeyRateLimit;
  unpaidAccountLimits?: OAuthClientUnpaidAccountLimits;
  /** Unset means allowed. False keeps the app's exchange keys paid-only. */
  unpaidAccountsAllowed?: boolean;
  overwatchProductId?: string;
  roles: OAuthClientRole[];
  // Null for legacy documents written before timestamps were enabled.
  createdAt: string | null;
  updatedAt: string | null;
}

/** Per-client counts for the admin OAuth Clients tab. Active users counts people whose last sign-in through the client falls in the window. */
export interface OAuthClientUsage {
  signups7d: number;
  signups30d: number;
  activeUsers7d: number;
  activeUsers30d: number;
}

export type OAuthClientUsageStats = Record<string, OAuthClientUsage>;

/** Where a user signed up and which apps they sign in to; names are null for a deleted client. */
export interface AdminUserOAuthApps {
  signupClient: { clientId: string; name: string | null } | null;
  apps: { clientId: string; name: string | null; firstSignInAt: string; lastSignInAt: string }[];
}

/** Create and rotate responses: the only place the plaintext secret ever appears. */
export interface OAuthClientWithSecret {
  client: OAuthClientView;
  clientSecret: string;
}

export const OAUTH_CLIENT_MAX_ROLES = 20;

/** A role key as the app will read it from its claims: short, lower-case and stable. */
export const oauthClientRoleKeySchema = z
  .string()
  .trim()
  .min(1, 'Role key is required')
  .max(32, 'Role key is too long')
  .regex(/^[a-z][a-z0-9_-]*$/, 'Use lower-case letters, digits, - and _, starting with a letter');

export const oauthClientRoleSchema = z
  .object({
    key: oauthClientRoleKeySchema,
    label: z.string().trim().min(1, 'Label is required').max(64, 'Label is too long'),
  })
  .strict();

export type OAuthClientRole = z.infer<typeof oauthClientRoleSchema>;

/** Assign or remove one role for one user; `clientId` is the OAuth client_id, not the record id. */
export const oauthClientRoleAssignmentInputSchema = z
  .object({
    clientId: z.string().trim().min(1, 'Client is required').max(200),
    role: oauthClientRoleKeySchema,
  })
  .strict();

export type OAuthClientRoleAssignmentInput = z.infer<typeof oauthClientRoleAssignmentInputSchema>;

/** A user holding a role on a client, as the OAuth clients admin page lists it. */
export interface OAuthClientRoleHolderView {
  userId: string;
  role: string;
  email: string | null;
  name: string | null;
  assignedBy: string;
  assignedAt: string;
}

/** How many holders of each role the admin page lists; `holderCounts` has the full number. */
export const OAUTH_CLIENT_ROLE_HOLDERS_SHOWN = 50;

/** A client's roles plus who holds each: the earliest OAUTH_CLIENT_ROLE_HOLDERS_SHOWN per role. */
export interface OAuthClientRolesView {
  roles: OAuthClientRole[];
  holders: OAuthClientRoleHolderView[];
  holderCounts: Record<string, number>;
}

/** One client's roles held by a user, as admin user detail lists them. */
export interface UserOAuthClientRolesView {
  clientId: string;
  clientName: string;
  isActive: boolean;
  roles: OAuthClientRole[];
  assigned: Array<{ role: string; label: string; assignedBy: string; assignedAt: string }>;
}

/**
 * RFC 7591 registration request for an MCP connector (POST /api/oauth/register). A connector is a public client
 * using PKCE and the code flow, so other auth methods, grant types and response types are refused. Other RFC 7591
 * fields (logo_uri, client_uri, ...) are dropped, not refused. Each redirect URI is classified separately by
 * classifyDcrRedirectUri (constants/mcpConnector.ts).
 */
export const mcpClientRegistrationRequestSchema = z.object({
  redirect_uris: z
    .array(z.string())
    .min(1, 'At least one redirect URI is required')
    .max(10, 'Too many redirect URIs')
    .refine(uris => new Set(uris).size === uris.length, 'Redirect URIs must be unique'),
  client_name: z.string().trim().min(1).max(100).optional(),
  token_endpoint_auth_method: z.literal('none').optional(),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
  response_types: z.array(z.literal('code')).optional(),
});

export type McpClientRegistrationRequest = z.infer<typeof mcpClientRegistrationRequestSchema>;
