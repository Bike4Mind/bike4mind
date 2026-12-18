import '../../registerMongoosePlugins';
import {
  IMongoDocument,
  IBaseRepository,
  OAUTH_CLIENT_TYPES,
  OAUTH_FEDERATED_SUBJECT_SOURCES,
  type OAuthClientType,
  type OAuthFederatedIdpConfig,
  type IUserApiKeyRateLimit,
  oauthClientRateLimitSchema,
  oauthClientUnpaidAccountLimitsSchema,
  type OAuthClientUnpaidAccountLimits,
  type OAuthClientRole,
} from '@bike4mind/common';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import mongoose, { Schema, model, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

/**
 * Trust config for a Pattern-A *federated* client. Its presence turns an ordinary
 * "Sign in with B4M" client into one allowed to mint per-user `ai:generate`
 * keys via `POST /api/oauth/ai-token`, by exchanging an ID token the app already
 * holds for its logged-in user. Absent -> the client cannot mint AI keys.
 *
 * Two issuer shapes are supported, discriminated by `subjectSource` (see
 * verifyFederatedIdToken.ts):
 *  - `'identities'` (default): the app's own AWS Cognito pool federates B4M as its
 *    upstream IdP, and the B4M user id arrives inside the Cognito `identities[]` claim.
 *  - `'sub'`: the app signs its users in against B4M's OIDC provider directly, so the
 *    B4M user id is the token's `sub` and there is no Cognito hop at all.
 *
 * The enums and `subjectSource` type come from `@bike4mind/common` (schemas/oauthClient.ts);
 * OAuthFederatedIdpConfig there mirrors this interface, so keep the two in sync.
 */
export interface IOAuthClientFederatedIdp {
  /** Expected `iss` of the ID token, e.g. `https://cognito-idp.<region>.amazonaws.com/<poolId>` or B4M's own APP_URL. */
  issuer: string;
  /**
   * JWKS endpoint. Defaults to `${issuer}/.well-known/jwks.json` (Cognito's layout)
   * when omitted, so it is REQUIRED for `subjectSource: 'sub'`: B4M publishes its
   * JWKS at `${issuer}/api/oauth/jwks`, which the default would never find.
   */
  jwksUri?: string;
  /** Expected `aud` claim - the app-client id (Cognito) or OAuth `client_id` (B4M) the token was issued to. */
  audience: string;
  /**
   * `identities[].providerName` that carries B4M's `sub` (== B4M user id) after
   * federation. Required for the `identities` source, meaningless for `sub`.
   */
  providerName?: string;
  /**
   * Where the B4M user id lives in the verified token. Absent means `'identities'`,
   * which is what keeps every already-registered client on its existing code path.
   */
  subjectSource?: OAuthFederatedIdpConfig['subjectSource'];
}

export interface IOAuthClientDocument extends IMongoDocument {
  clientId: string;
  clientSecretHash: string;
  name: string; // e.g. "VibesWire", "VibesTrader"
  redirectUris: string[];
  /** Exact-match targets for OIDC RP-Initiated Logout (`post_logout_redirect_uri`). */
  postLogoutRedirectUris: string[];
  allowedScopes: string[];
  /**
   * How the client authenticates at the token endpoint (RFC 8414 metadata) and,
   * by the same token, whether PKCE is required:
   * - 'none': public client, no secret; MUST use PKCE on the auth-code exchange.
   * - 'client_secret_post': confidential client; MUST present its secret.
   * Defaults to 'none' so an unclassified client is treated as public (PKCE-gated),
   * never as an implicitly-trusted secret holder.
   */
  tokenEndpointAuthMethod: 'none' | 'client_secret_post';
  /**
   * Trust class, and with it what the token endpoint issues:
   * - 'first-party': a client B4M owns; receives a full first-party session (access + refresh),
   *   unchanged legacy behavior, reachable across the API.
   * - 'relying-party': a third-party client; receives a scope/audience-bound OAuth access token
   *   (no first-party refresh), default-denied at the route layer except OAuth-reachable routes,
   *   and gated by recorded user consent (see OAuthGrant).
   * Defaults to 'first-party' so existing clients grandfather in with no behavior change; a client
   * is opted into the restricted treatment only by an explicit reclassification.
   */
  clientType: OAuthClientType;
  isActive: boolean;
  /** Populated only for Pattern-A federated clients; gates the AI-token exchange. */
  federatedIdp?: IOAuthClientFederatedIdp;
  rateLimit?: IUserApiKeyRateLimit;
  /** Replaces the global untrusted API key limits for this client's exchange keys while the owner is unpaid. */
  unpaidAccountLimits?: OAuthClientUnpaidAccountLimits;
  /** Unset means allowed; false keeps this client's exchange keys paid-only. */
  unpaidAccountsAllowed?: boolean;
  /**
   * The Overwatch product an account created to sign in to this client is credited to, with its
   * later payments (apps/client server/analytics/oauthSignupCredit.ts). Absent: no credit.
   */
  overwatchProductId?: string;
  /** The roles this app offers its users; who holds each is OAuthClientRoleAssignmentModel. */
  roles: OAuthClientRole[];
  roleMutationVersion?: number;
  /** Dynamic registration (mcp-connector) only: false when a redirect URI is off the allowlist. Absent = verified. */
  registrationVerified?: boolean;
  /** Dynamic registration only: when an unused registration is deleted (TTL index). Unset on first code exchange. */
  registrationExpiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface IOAuthClientRepository extends IBaseRepository<IOAuthClientDocument> {
  findByClientId(clientId: string): Promise<IOAuthClientDocument | null>;
  /** Batch lookup -- returns a map keyed by clientId. Includes inactive clients (no isActive filter)
   *  so callers listing a user's grants show the real name even after a client is deactivated. */
  findByClientIds(clientIds: string[]): Promise<Map<string, IOAuthClientDocument>>;
  verifyClientSecret(clientId: string, secret: string): Promise<IOAuthClientDocument | null>;
  /** Stores an RFC 7591 registration as a public `mcp-connector` client with a random client_id. */
  createDynamicConnector(params: CreateDynamicConnectorParams): Promise<IOAuthClientDocument>;
  /** Stops a dynamic registration from expiring once it has been used. Idempotent. */
  markRegistrationUsed(clientId: string): Promise<void>;
}

export type CreateDynamicConnectorParams = {
  name: string;
  redirectUris: string[];
  verified: boolean;
  expiresAt: Date;
};

type IOAuthClientModel = Model<IOAuthClientDocument>;

/**
 * Conditional `required` for the federatedIdp subdocument. Deliberately no Mongoose
 * default on `subjectSource`: absent has to keep meaning `'identities'` so no stored
 * document changes meaning and no migration is needed.
 */
type FederatedIdpValidationContext = { subjectSource?: string };

function requiredWhenSubjectSourceIs(source: (typeof OAUTH_FEDERATED_SUBJECT_SOURCES)[number]) {
  return function (this: FederatedIdpValidationContext) {
    return this.subjectSource === source;
  };
}

function requiredWhenSubjectSourceIsNot(source: (typeof OAUTH_FEDERATED_SUBJECT_SOURCES)[number]) {
  return function (this: FederatedIdpValidationContext) {
    return this.subjectSource !== source;
  };
}

const OAuthClientSchema = new Schema<IOAuthClientDocument>(
  {
    clientId: { type: String, required: true, unique: true },
    clientSecretHash: { type: String, required: true },
    name: { type: String, required: true },
    redirectUris: [{ type: String, required: true }],
    postLogoutRedirectUris: { type: [String], default: [] },
    allowedScopes: { type: [String], default: ['openid', 'email', 'profile'] },
    tokenEndpointAuthMethod: { type: String, enum: ['none', 'client_secret_post'], default: 'none' },
    clientType: { type: String, enum: [...OAUTH_CLIENT_TYPES], default: 'first-party' },
    isActive: { type: Boolean, default: true },
    registrationVerified: { type: Boolean },
    registrationExpiresAt: { type: Date },
    // Pattern-A federated trust config. Absent (default) for ordinary "Sign in with B4M" clients;
    // its presence is the gate for the AI-token exchange endpoint. `_id: false` - it's an inline value.
    federatedIdp: {
      type: new Schema<IOAuthClientFederatedIdp>(
        {
          issuer: { type: String, required: true },
          // Required only for the `sub` source: the omitted-jwksUri default derives
          // Cognito's `/.well-known/jwks.json`, which 404s against B4M's own issuer.
          // Registration time is the only moment an integrator can fix that, so it is
          // a hard error here rather than a runtime verification failure later.
          jwksUri: { type: String, required: requiredWhenSubjectSourceIs('sub') },
          audience: { type: String, required: true },
          providerName: { type: String, required: requiredWhenSubjectSourceIsNot('sub') },
          subjectSource: { type: String, enum: [...OAUTH_FEDERATED_SUBJECT_SOURCES] },
        },
        { _id: false }
      ),
      required: false,
    },
    overwatchProductId: { type: String, required: false },
    roles: {
      type: [
        new Schema<OAuthClientRole>(
          { key: { type: String, required: true }, label: { type: String, required: true } },
          { _id: false }
        ),
      ],
      default: [],
    },
    roleMutationVersion: { type: Number, select: false },
    unpaidAccountsAllowed: { type: Boolean, required: false },
    rateLimit: {
      type: new Schema<IUserApiKeyRateLimit>(
        {
          requestsPerMinute: { type: Number, required: true },
          requestsPerDay: { type: Number, required: true },
        },
        { _id: false }
      ),
      required: false,
      validate: (value: IUserApiKeyRateLimit | null | undefined) =>
        value === undefined ||
        (value !== null &&
          oauthClientRateLimitSchema.safeParse({
            requestsPerMinute: value.requestsPerMinute,
            requestsPerDay: value.requestsPerDay,
          }).success),
    },
    unpaidAccountLimits: {
      type: new Schema<OAuthClientUnpaidAccountLimits>(
        {
          requestsPerMinute: { type: Number, required: true },
          requestsPerDay: { type: Number, required: true },
          tokensPerMinute: { type: Number, required: true },
          maxConcurrent: { type: Number, required: true },
        },
        { _id: false }
      ),
      required: false,
      validate: (value: OAuthClientUnpaidAccountLimits | null | undefined) =>
        value === undefined ||
        (value !== null &&
          oauthClientUnpaidAccountLimitsSchema.safeParse({
            requestsPerMinute: value.requestsPerMinute,
            requestsPerDay: value.requestsPerDay,
            tokensPerMinute: value.tokensPerMinute,
            maxConcurrent: value.maxConcurrent,
          }).success),
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret) {
        (ret as Partial<typeof ret>).clientSecretHash = undefined;
        return ret;
      },
    },
  }
);

/**
 * Matches every client except dynamic registrations (createDynamicConnector always sets registrationVerified), whose
 * names are self-chosen and unauthenticated, so they must not occupy the admin name namespace.
 */
export const NOT_DYNAMICALLY_REGISTERED = { registrationVerified: { $exists: false } } as const;

OAuthClientSchema.index({ clientId: 1, isActive: 1 });
// Reaps unused dynamic registrations; rows without the field (every admin-created client) are never touched.
OAuthClientSchema.index({ registrationExpiresAt: 1 }, { expireAfterSeconds: 0 });

class OAuthClientRepository extends BaseRepository<IOAuthClientDocument> implements IOAuthClientRepository {
  constructor(m: IOAuthClientModel) {
    super(m);
  }

  findByClientId(clientId: string) {
    return this.model.findOne({ clientId, isActive: true }).exec();
  }

  async findByClientIds(clientIds: string[]): Promise<Map<string, IOAuthClientDocument>> {
    const docs = await this.model.find({ clientId: { $in: clientIds } }).exec();
    return new Map(docs.map(d => [d.clientId, d]));
  }

  async verifyClientSecret(clientId: string, secret: string): Promise<IOAuthClientDocument | null> {
    const client = await this.model.findOne({ clientId, isActive: true }).select('+clientSecretHash').exec();
    if (!client) return null;
    const match = await bcrypt.compare(secret, client.clientSecretHash);
    return match ? client : null;
  }

  async createDynamicConnector({ name, redirectUris, verified, expiresAt }: CreateDynamicConnectorParams) {
    // clientSecretHash is required, but a 'none'-auth client never presents a secret: store the hash of one nobody keeps.
    const clientSecretHash = await bcrypt.hash(randomBytes(32).toString('base64url'), 10);
    return this.model.create({
      clientId: `mcp_${randomBytes(16).toString('base64url')}`,
      clientSecretHash,
      name,
      redirectUris,
      allowedScopes: [],
      tokenEndpointAuthMethod: 'none',
      clientType: 'mcp-connector',
      registrationVerified: verified,
      registrationExpiresAt: expiresAt,
    });
  }

  async markRegistrationUsed(clientId: string) {
    await this.model
      .updateOne(
        { clientId, registrationExpiresAt: { $exists: true } },
        { $unset: { registrationExpiresAt: 1 } },
        { runValidators: true }
      )
      .exec();
  }
}

export const OAuthClientModel =
  (mongoose.models['OAuthClient'] as IOAuthClientModel) ??
  model<IOAuthClientDocument>('OAuthClient', OAuthClientSchema);

export const oauthClientRepository = new OAuthClientRepository(OAuthClientModel);
