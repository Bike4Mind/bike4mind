import '../../registerMongoosePlugins';
import {
  IMcpConnectionDocument,
  IMcpConnectionRepository,
  IMcpConnectionSummary,
  IMcpConnectionTool,
  McpConnectionLastErrorInput,
  IMongoDocument,
  McpConnectionOwner,
  McpConnectionProtectedFieldError,
  McpConnectionSlugConflictError,
  McpRefreshLeaseResult,
  McpConnectionStatus,
  McpDiscoveryUpdate,
  McpOAuthConfigUpdate,
  McpOAuthTokenUpdate,
  McpToolSettingsUpdate,
  McpToolVersionConflictError,
  McpConnectionSettingsUpdate,
  McpApiKeyUpdate,
  McpConnectionCapError,
  MCP_CONNECTION_LIMITS,
  MCP_CONNECTION_PROTECTED_FIELDS,
  mcpConnectionOwnerProblem,
  RepositoryPatch,
  RepositoryUpdateOptions,
  MCP_API_KEY_SCHEMES,
  MCP_CONNECTION_AUTH_KINDS,
  MCP_CONNECTION_ERROR_CODES,
  MCP_CONNECTION_OWNER_TYPES,
  MCP_CONNECTION_SECRET_PATHS,
  MCP_CONNECTION_SLUG_PATTERN,
  MCP_CONNECTION_STATUSES,
  MCP_CONNECTION_TRANSPORTS,
  MCP_OAUTH_CLIENT_MODES,
  MCP_TOOL_APPROVAL_MODES,
  MCP_TOOL_STATES,
  PLATFORM_MCP_OWNER,
  isValidMcpConnectionSlug,
} from '@bike4mind/common';
import mongoose, { Schema, Model, model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

/** How long a refresh lease is held before another caller may take it over (design 4.7). */
export const MCP_REFRESH_LEASE_TTL_MS = 30_000;

export class McpConnectionOwnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConnectionOwnerError';
  }
}

/**
 * JSON Schema keys collide with Mongo field-name rules: `$defs`, `$ref` and `$schema` start with `$`
 * and property names may contain `.`. Mongoose's update casting silently dropped a top-level `$defs`
 * (leaving a dangling `$ref`), so every writer of `tools` escapes the keys (`escapeToolSchemas`) and
 * the path getter restores them on read. `~` is the escape character and is itself escaped, so any
 * key round-trips. Not a setter: update casting strips the keys before a setter would run.
 */
function escapeSchemaKey(key: string): string {
  return key.replace(/~/g, '~t').replace(/\./g, '~p').replace(/^\$/, '~d');
}

function unescapeSchemaKey(key: string): string {
  return key.replace(/~(d|p|t)/g, (_match, code: string) => (code === 'd' ? '$' : code === 'p' ? '.' : '~'));
}

// Discovery refuses schemas nested deeper than 32 (toolDiscovery.ts in @bike4mind/server-utils);
// this bound only keeps a hand-written value from exhausting the stack.
const SCHEMA_KEY_MAP_MAX_DEPTH = 64;

function mapSchemaKeys(value: unknown, mapKey: (key: string) => string, depth = 0): unknown {
  if (depth > SCHEMA_KEY_MAP_MAX_DEPTH) throw new RangeError('Tool input schema is nested too deeply');
  if (Array.isArray(value)) return value.map(item => mapSchemaKeys(item, mapKey, depth + 1));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        mapKey(key),
        mapSchemaKeys(item, mapKey, depth + 1),
      ])
    );
  }
  return value;
}

function escapeToolSchemas(tools: IMcpConnectionTool[] | undefined): IMcpConnectionTool[] | undefined {
  return tools?.map(tool => ({
    ...tool,
    inputSchema: mapSchemaKeys(tool.inputSchema ?? {}, escapeSchemaKey) as Record<string, unknown>,
  }));
}

/**
 * Bytes `tools` occupies once its schema keys are escaped, which is what the `maxToolsBytes` bound
 * is held to. Discovery uses it to drop tools that would not fit instead of failing the write.
 */
export function measureStoredMcpToolsBytes(tools: IMcpConnectionTool[]): number {
  return Buffer.byteLength(JSON.stringify(escapeToolSchemas(tools)));
}

const McpConnectionToolSchema = new Schema<IMcpConnectionTool>(
  {
    name: { type: String, required: true, maxlength: MCP_CONNECTION_LIMITS.toolNameLength },
    title: { type: String, maxlength: MCP_CONNECTION_LIMITS.serverInfoFieldLength },
    description: { type: String, default: '', maxlength: MCP_CONNECTION_LIMITS.toolDescriptionLength },
    descriptionRawHash: { type: String, required: true },
    inputSchema: {
      type: Schema.Types.Mixed,
      default: {},
      get: (value: unknown) => mapSchemaKeys(value, unescapeSchemaKey),
    },
    annotations: { type: Schema.Types.Mixed },
    versionHash: { type: String },
    enabled: { type: Boolean, required: true },
    approval: { type: String, enum: MCP_TOOL_APPROVAL_MODES, default: 'default' },
    state: { type: String, enum: MCP_TOOL_STATES, required: true },
    firstSeenAt: { type: Date, required: true },
  },
  { _id: false, minimize: false }
);

function toolsWithinBounds(tools: unknown): boolean {
  if (!Array.isArray(tools)) return true;
  if (tools.length > MCP_CONNECTION_LIMITS.maxTools) return false;
  return Buffer.byteLength(JSON.stringify(tools)) <= MCP_CONNECTION_LIMITS.maxToolsBytes;
}

const serverInfoField = { type: String, maxlength: MCP_CONNECTION_LIMITS.serverInfoFieldLength };

const MCP_CONNECTION_DETECTED_TRANSPORTS = MCP_CONNECTION_TRANSPORTS.filter(transport => transport !== 'auto');

function normalizeUrlHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

// Secrets are `select: false` (see MCP_CONNECTION_SECRET_PATHS); credential reads opt back in.
// `aggregate()`, `distinct()` and the raw driver collection bypass `select: false`: never point one
// at this collection without an explicit projection that drops every secret path.
const McpConnectionSchema = new Schema<IMcpConnectionDocument>(
  {
    ownerType: { type: String, enum: MCP_CONNECTION_OWNER_TYPES, required: true },
    ownerKey: { type: String, required: true },
    userId: { type: String, required: true },
    organizationId: { type: String },
    definitionId: { type: String },
    presetId: { type: String },
    slug: {
      type: String,
      required: true,
      match: MCP_CONNECTION_SLUG_PATTERN,
      validate: { validator: isValidMcpConnectionSlug, message: 'This slug is reserved' },
    },
    displayName: { type: String, required: true, maxlength: MCP_CONNECTION_LIMITS.displayNameLength },
    description: { type: String, maxlength: MCP_CONNECTION_LIMITS.descriptionLength },
    urlEnc: { type: String, required: true, select: false },
    displayUrl: { type: String, required: true },
    // Host-policy patterns are lowercase with no trailing dot, so store the host the same way:
    // `evil.com.` must not slip past a blocklist entry for `evil.com`.
    urlHost: { type: String, required: true, set: normalizeUrlHost },
    transport: { type: String, enum: MCP_CONNECTION_TRANSPORTS, default: 'auto' },
    detectedTransport: { type: String, enum: MCP_CONNECTION_DETECTED_TRANSPORTS },
    auth: {
      kind: { type: String, enum: MCP_CONNECTION_AUTH_KINDS, required: true },
      oauth: {
        type: new Schema(
          {
            resource: { type: String, required: true },
            resourceMetadataUrl: { type: String },
            issuer: { type: String, required: true },
            authorizationServerUrl: { type: String, required: true },
            tokenEndpoint: { type: String },
            revocationEndpoint: { type: String },
            registrationEndpoint: { type: String },
            tokenEndpointAuthMethod: { type: String },
            issParameterSupported: { type: Boolean },
            scopes: {
              type: [String],
              default: [],
              validate: {
                validator: (scopes: unknown) =>
                  !Array.isArray(scopes) || scopes.length <= MCP_CONNECTION_LIMITS.maxScopes,
                message: `At most ${MCP_CONNECTION_LIMITS.maxScopes} OAuth scopes`,
              },
            },
            clientMode: { type: String, enum: MCP_OAUTH_CLIENT_MODES, required: true },
            clientRegistrationId: { type: String },
            manualClientIdEnc: { type: String, select: false },
            manualClientSecretEnc: { type: String, select: false },
            accessTokenEnc: { type: String, select: false },
            refreshTokenEnc: { type: String, select: false },
            hasAccessToken: { type: Boolean },
            hasRefreshToken: { type: Boolean },
            expiresAt: { type: Date },
            grantedScope: { type: String },
            tokenIssuer: { type: String },
          },
          { _id: false }
        ),
        required: false,
      },
      apiKey: {
        type: new Schema(
          {
            headerName: { type: String, required: true },
            scheme: { type: String, enum: MCP_API_KEY_SCHEMES },
            valueEnc: { type: String, required: true, select: false },
            last4: { type: String, required: true },
          },
          { _id: false }
        ),
        required: false,
      },
    },
    status: { type: String, enum: MCP_CONNECTION_STATUSES, required: true },
    lastError: {
      type: new Schema(
        {
          code: { type: String, enum: MCP_CONNECTION_ERROR_CODES, required: true },
          message: { type: String, maxlength: MCP_CONNECTION_LIMITS.lastErrorMessageLength },
          at: Date,
          requiredScope: { type: String, maxlength: MCP_CONNECTION_LIMITS.requiredScopeLength },
        },
        { _id: false }
      ),
      required: false,
    },
    serverInfo: {
      type: new Schema(
        { name: serverInfoField, version: serverInfoField, protocolVersion: serverInfoField },
        { _id: false }
      ),
      required: false,
    },
    tools: {
      type: [McpConnectionToolSchema],
      default: [],
      validate: {
        validator: toolsWithinBounds,
        message: `At most ${MCP_CONNECTION_LIMITS.maxTools} tools and ${MCP_CONNECTION_LIMITS.maxToolsBytes} bytes`,
      },
    },
    toolsFingerprint: { type: String },
    toolsFetchedAt: { type: Date },
    toolsDropped: { type: Number },
    toolsRevision: { type: Number, default: 0 },
    authChallenge: {
      type: new Schema(
        {
          resourceMetadataUrl: { type: String, maxlength: MCP_CONNECTION_LIMITS.authChallengeUrlLength },
          scope: { type: String, maxlength: MCP_CONNECTION_LIMITS.requiredScopeLength },
          at: { type: Date, required: true },
        },
        { _id: false }
      ),
      required: false,
    },
    enabled: { type: Boolean, required: true, default: true },
    lastUsedAt: { type: Date },
    refreshLease: {
      type: new Schema(
        { holder: { type: String, required: true }, until: { type: Date, required: true } },
        { _id: false }
      ),
      required: false,
    },
  },
  {
    timestamps: true,
    minimize: false,
    // `getters` restores the escaped tool input-schema keys on every read.
    toJSON: { virtuals: true, getters: true, minimize: false },
    toObject: { virtuals: true, getters: true, minimize: false },
  }
);

// Writes after create cannot break this: the generic writers refuse the owner fields, the OAuth
// and lease writers filter on ownerType 'user', and the API key writer refuses an org definition.
McpConnectionSchema.pre('validate', function () {
  const problem = mcpConnectionOwnerProblem(this.toObject());
  if (problem) throw new McpConnectionOwnerError(problem);
});

McpConnectionSchema.index({ ownerType: 1, ownerKey: 1, slug: 1 }, { unique: true, name: 'mcpconn_owner_slug' });
// Hot path of every chat turn and agent run, mirroring McpServer's mcp_user_enabled.
McpConnectionSchema.index({ userId: 1, enabled: 1 }, { name: 'mcpconn_user_enabled' });
McpConnectionSchema.index({ organizationId: 1, ownerType: 1 }, { name: 'mcpconn_org_owner_type' });
// Kill-switch and blocklist sweeps by host.
McpConnectionSchema.index({ urlHost: 1 }, { name: 'mcpconn_url_host' });
// Cascade when an org definition is removed.
McpConnectionSchema.index({ definitionId: 1 }, { sparse: true, name: 'mcpconn_definition' });

export interface IMcpConnectionModel extends Model<IMcpConnectionDocument & IMongoDocument> {}
export const McpConnection: IMcpConnectionModel =
  mongoose.models.McpConnection ?? model<IMcpConnectionDocument>('McpConnection', McpConnectionSchema);

const SUMMARY_PROJECTION = { 'tools.inputSchema': 0 } as const;

const WITH_CREDENTIALS = MCP_CONNECTION_SECRET_PATHS.map(path => `+${path}`).join(' ');

const PLATFORM_LAST_USED_INTERVAL_MS = 60_000;

/** `create` returns the inserted values, which include any secrets the caller just wrote. */
function stripSecrets<T extends IMcpConnectionDocument>(doc: T): T {
  for (const path of MCP_CONNECTION_SECRET_PATHS) {
    const keys = path.split('.');
    const leaf = keys.pop()!;
    const parent = keys.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], doc);
    if (parent && typeof parent === 'object') delete (parent as Record<string, unknown>)[leaf];
  }
  return doc;
}

type ConnectionDoc = IMcpConnectionDocument & IMongoDocument;

const PROTECTED_FIELDS: ReadonlySet<string> = new Set(MCP_CONNECTION_PROTECTED_FIELDS);

/** Throws when `data` (a whole doc, a partial or dotted paths) or the `unset` option names a protected field. */
function assertNoProtectedFields(data: Record<string, unknown>, options?: Record<string, unknown>): void {
  const unset = Array.isArray(options?.unset) ? (options.unset as unknown[]) : [];
  for (const key of [...Object.keys(data), ...unset.filter((k): k is string => typeof k === 'string')]) {
    const root = key.split('.')[0]!;
    if (PROTECTED_FIELDS.has(root)) throw new McpConnectionProtectedFieldError(root);
  }
}

// The base repository does not run schema validators on its updates; force them here so a generic
// write cannot store a slug, status or enum value that `create` would have refused.
function withValidators(options?: RepositoryUpdateOptions<ConnectionDoc>): RepositoryUpdateOptions<ConnectionDoc> {
  return { ...options, runValidators: true };
}

function isOwnerSlugDuplicate(error: unknown): boolean {
  const mongoError = error as { code?: number; keyPattern?: Record<string, unknown>; message?: string };
  return (
    mongoError?.code === 11000 &&
    (Boolean(mongoError.keyPattern?.slug) || /mcpconn_owner_slug/.test(mongoError.message ?? ''))
  );
}

const OAUTH_TOKEN_FIELDS = ['refreshTokenEnc', 'expiresAt', 'grantedScope', 'tokenIssuer'] as const;

/**
 * The `$set`/`$unset` for a token write. `clearOmitted` names the optional fields an omission clears
 * rather than keeps (see McpOAuthTokenUpdate for which write clears what). The presence markers
 * move in the same write as the ciphertext they describe.
 */
function oauthTokenWrite(
  tokens: McpOAuthTokenUpdate,
  clearOmitted: readonly (typeof OAUTH_TOKEN_FIELDS)[number][]
): { $set: Record<string, unknown>; $unset: Record<string, 1> } {
  const $set: Record<string, unknown> = {
    'auth.oauth.accessTokenEnc': tokens.accessTokenEnc,
    'auth.oauth.hasAccessToken': true,
  };
  const $unset: Record<string, 1> = {};
  for (const field of OAUTH_TOKEN_FIELDS) {
    if (tokens[field] !== undefined) $set[`auth.oauth.${field}`] = tokens[field];
    else if (clearOmitted.includes(field)) $unset[`auth.oauth.${field}`] = 1;
  }
  if (tokens.refreshTokenEnc !== undefined) $set['auth.oauth.hasRefreshToken'] = true;
  else if (clearOmitted.includes('refreshTokenEnc')) $set['auth.oauth.hasRefreshToken'] = false;
  return { $set, $unset };
}

/** Every `auth.oauth` field `setOAuthConfig` owns; the token fields are written only by the token writers. */
const OAUTH_CONFIG_FIELDS = [
  'resource',
  'resourceMetadataUrl',
  'issuer',
  'authorizationServerUrl',
  'tokenEndpoint',
  'revocationEndpoint',
  'registrationEndpoint',
  'tokenEndpointAuthMethod',
  'issParameterSupported',
  'scopes',
  'clientMode',
  'clientRegistrationId',
  'manualClientIdEnc',
  'manualClientSecretEnc',
] as const satisfies readonly (keyof McpOAuthConfigUpdate)[];

// A probe or refresh that finishes after a disconnect must not re-offer an OAuth connection with no token.
const CONNECTABLE_FILTER: mongoose.QueryFilter<ConnectionDoc> = {
  $or: [{ 'auth.kind': { $ne: 'oauth' } }, { 'auth.oauth.hasAccessToken': true }],
};

const TOOL_APPROVAL_MODES: ReadonlySet<string> = new Set(MCP_TOOL_APPROVAL_MODES);
const TOOL_STATES: ReadonlySet<string> = new Set(MCP_TOOL_STATES);

class McpConnectionRepository extends BaseRepository<ConnectionDoc> implements IMcpConnectionRepository {
  update(data: Partial<ConnectionDoc>, options?: RepositoryUpdateOptions<ConnectionDoc>): Promise<ConnectionDoc | null>;
  update(
    data: RepositoryPatch<ConnectionDoc>,
    options?: RepositoryUpdateOptions<ConnectionDoc>
  ): Promise<ConnectionDoc | null>;
  async update(data: Partial<ConnectionDoc>, options?: RepositoryUpdateOptions<ConnectionDoc>) {
    assertNoProtectedFields(data, options);
    try {
      return await super.update(data, withValidators(options));
    } catch (error) {
      if (isOwnerSlugDuplicate(error)) throw new McpConnectionSlugConflictError(data.slug ?? '');
      throw error;
    }
  }

  updateGuarded(
    data: Partial<ConnectionDoc>,
    options?: RepositoryUpdateOptions<ConnectionDoc>
  ): Promise<ConnectionDoc | null>;
  updateGuarded(
    data: RepositoryPatch<ConnectionDoc>,
    options?: RepositoryUpdateOptions<ConnectionDoc>
  ): Promise<ConnectionDoc | null>;
  async updateGuarded(data: Partial<ConnectionDoc>, options?: RepositoryUpdateOptions<ConnectionDoc>) {
    assertNoProtectedFields(data, options);
    try {
      return await super.updateGuarded(data, withValidators(options));
    } catch (error) {
      if (isOwnerSlugDuplicate(error)) throw new McpConnectionSlugConflictError(data.slug ?? '');
      throw error;
    }
  }

  async updateMany(
    filter: Record<string, unknown>,
    data: Partial<ConnectionDoc>,
    options?: RepositoryUpdateOptions<ConnectionDoc>
  ) {
    assertNoProtectedFields(data, options);
    return super.updateMany(filter, data, withValidators(options));
  }

  async create(data: Omit<IMcpConnectionDocument, 'id' | 'updatedAt' | 'createdAt'>) {
    const problem = mcpConnectionOwnerProblem(data);
    if (problem) throw new McpConnectionOwnerError(problem);
    const oauth = data.auth?.oauth;
    const escaped = { ...data, tools: escapeToolSchemas(data.tools) ?? [] };
    const withMarkers = oauth
      ? {
          ...escaped,
          auth: {
            ...data.auth,
            oauth: {
              ...oauth,
              hasAccessToken: oauth.accessTokenEnc !== undefined,
              hasRefreshToken: oauth.refreshTokenEnc !== undefined,
            },
          },
        }
      : escaped;
    try {
      return stripSecrets(await super.create(withMarkers));
    } catch (error) {
      if (isOwnerSlugDuplicate(error)) throw new McpConnectionSlugConflictError(data.slug);
      throw error;
    }
  }

  async createWithinUserCap(
    data: Omit<IMcpConnectionDocument, 'id' | 'updatedAt' | 'createdAt'>,
    cap: number
  ): Promise<IMcpConnectionDocument> {
    if (data.ownerType !== 'user') throw new McpConnectionOwnerError('The per-user cap applies to user connections');
    if ((await this.countForUser(data.userId)) >= cap) throw new McpConnectionCapError(cap);
    const created = await this.create(data);
    // Re-count once the insert is visible. The last survivor to insert counted every other survivor,
    // so survivors never exceed the cap; racers at the boundary may all roll back (a retry fixes it).
    if ((await this.countForUser(data.userId)) > cap) {
      await this.model.deleteOne({ _id: created.id });
      throw new McpConnectionCapError(cap);
    }
    return created;
  }

  async findByIdForOwner(id: string, owner: McpConnectionOwner): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return (await this.findOne({ _id: id, ownerType: owner.ownerType, ownerKey: owner.ownerKey })) ?? null;
  }

  /** Owner-scoped so a request-supplied id can never read another owner's ciphertext. */
  async findByIdWithCredentials(id: string, owner: McpConnectionOwner): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const result = await this.model
      .findOne({ _id: id, ownerType: owner.ownerType, ownerKey: owner.ownerKey })
      .select(WITH_CREDENTIALS);
    return result?.toJSON() ?? null;
  }

  async listForUser(
    userId: string,
    options: { slugs?: string[]; platformIds?: readonly string[] } = {}
  ): Promise<IMcpConnectionDocument[]> {
    const offered = {
      enabled: true,
      status: 'connected',
      ...(options.slugs ? { slug: { $in: options.slugs } } : {}),
    };
    // A platform connector is off for each user until they switch it on, so none is listed by default.
    const platformIds = (options.platformIds ?? []).filter(id => mongoose.isObjectIdOrHexString(id));
    // Oldest first, so the same connectors survive the per-turn tool cap on every turn.
    const oldestFirst = { sort: { createdAt: 1 } };
    const [own, platform] = await Promise.all([
      this.find({ userId, ownerType: 'user', ...offered }, oldestFirst),
      platformIds.length > 0
        ? this.find({ ...PLATFORM_MCP_OWNER, _id: { $in: platformIds }, ...offered }, oldestFirst)
        : [],
    ]);
    if (platform.length === 0) return own;
    // The user's own connection keeps a shared slug whatever its state, so switching it off never
    // hands its `<slug>__<tool>` names to another server.
    const held = new Set<string>(
      await this.model.distinct('slug', {
        ownerType: 'user',
        ownerKey: userId,
        slug: { $in: platform.map(connection => connection.slug) },
      })
    );
    return [...own, ...platform.filter(connection => !held.has(connection.slug))];
  }

  async listAllForUser(userId: string): Promise<IMcpConnectionSummary[]> {
    return this.findSummaries({ userId, ownerType: 'user' });
  }

  async countForUser(userId: string): Promise<number> {
    return this.model.countDocuments({ userId, ownerType: 'user' });
  }

  async listPlatform(): Promise<IMcpConnectionSummary[]> {
    return this.findSummaries({ ...PLATFORM_MCP_OWNER });
  }

  async listPlatformByHost(urlHost: string): Promise<IMcpConnectionSummary[]> {
    return this.findSummaries({ ...PLATFORM_MCP_OWNER, urlHost: urlHost.toLowerCase() });
  }

  async listPlatformSlugs(): Promise<string[]> {
    return this.model.distinct('slug', { ...PLATFORM_MCP_OWNER });
  }

  async listForOrg(organizationId: string): Promise<IMcpConnectionSummary[]> {
    return this.findSummaries({ organizationId, ownerType: 'org' });
  }

  async findByUrlHost(urlHost: string): Promise<IMcpConnectionSummary[]> {
    return this.findSummaries({ urlHost: urlHost.toLowerCase() });
  }

  async listMemberConnections(
    organizationId: string,
    memberUserIds: readonly string[],
    options: { urlHost?: string } = {}
  ): Promise<IMcpConnectionSummary[]> {
    if (memberUserIds.length === 0) return [];
    return this.findSummaries({
      organizationId,
      ownerType: 'user',
      userId: { $in: [...memberUserIds] },
      ...(options.urlHost ? { urlHost: options.urlHost.toLowerCase() } : {}),
    });
  }

  async findByDefinitionId(definitionId: string): Promise<IMcpConnectionSummary[]> {
    return this.findSummaries({ definitionId, ownerType: 'user' });
  }

  async deleteByDefinitionId(definitionId: string): Promise<number> {
    const result = await this.model.deleteMany({ definitionId, ownerType: 'user' });
    return result.deletedCount;
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const result = await this.model.deleteMany({ ownerType: 'user', ownerKey: userId });
    return result.deletedCount;
  }

  /** Exclusive projection, so mongoose still applies every schema `select: false` on top of it. */
  private async findSummaries(filter: Record<string, unknown>): Promise<IMcpConnectionSummary[]> {
    const docs = await this.model.find(filter, SUMMARY_PROJECTION).sort({ createdAt: 1 });
    return docs.map(doc => doc.toObject() as IMcpConnectionSummary);
  }

  async rename(id: string, owner: McpConnectionOwner, displayName: string): Promise<IMcpConnectionDocument | null> {
    return this.updateForOwner(id, owner, { displayName });
  }

  async setEnabled(id: string, owner: McpConnectionOwner, enabled: boolean): Promise<IMcpConnectionDocument | null> {
    return this.updateForOwner(id, owner, { enabled });
  }

  async setToolSettings(
    id: string,
    owner: McpConnectionOwner,
    settings: McpToolSettingsUpdate[]
  ): Promise<IMcpConnectionDocument | null> {
    return this.updateSettings(id, owner, { tools: settings });
  }

  /**
   * One update: `arrayFilters` (identifier `t<i>` per tool) for the review, so a partial failure
   * cannot leave half a review applied. A versioned entry is also an `$elemMatch` on the query, so
   * a tool that changed since review makes the whole write match nothing. Duplicate names collapse
   * to the last entry: two filters resolving to the same element would make the server reject the
   * whole write as a path conflict.
   */
  async updateSettings(
    id: string,
    owner: McpConnectionOwner,
    update: McpConnectionSettingsUpdate
  ): Promise<IMcpConnectionDocument | null> {
    const byName = new Map<string, McpToolSettingsUpdate>();
    for (const entry of update.tools ?? []) {
      if (entry.approval !== undefined && !TOOL_APPROVAL_MODES.has(entry.approval)) {
        throw new Error(`Invalid tool approval mode: ${entry.approval}`);
      }
      if (entry.state !== undefined && !TOOL_STATES.has(entry.state)) {
        throw new Error(`Invalid tool state: ${entry.state}`);
      }
      byName.set(entry.name, { ...byName.get(entry.name), ...entry });
    }

    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};
    if (update.displayName !== undefined) set.displayName = update.displayName;
    if (update.description) set.description = update.description;
    else if (update.description === '') unset.description = 1;
    if (update.enabled !== undefined) set.enabled = update.enabled;
    const arrayFilters: Record<string, string>[] = [];
    const versionGuards: Record<string, unknown>[] = [];
    for (const entry of byName.values()) {
      if (entry.versionHash !== undefined) {
        versionGuards.push({ tools: { $elemMatch: { name: entry.name, versionHash: entry.versionHash } } });
      }
      const fields = (['enabled', 'approval', 'state'] as const).filter(field => entry[field] !== undefined);
      if (fields.length === 0) continue;
      const ident = `t${arrayFilters.length}`;
      arrayFilters.push({ [`${ident}.name`]: entry.name });
      for (const field of fields) set[`tools.$[${ident}].${field}`] = entry[field];
    }
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const ownerFilter = { _id: id, ownerType: owner.ownerType, ownerKey: owner.ownerKey };
    const filter = versionGuards.length > 0 ? { ...ownerFilter, $and: versionGuards } : ownerFilter;
    const touchesTools = arrayFilters.length > 0;
    const hasSet = Object.keys(set).length > 0;
    const hasUnset = Object.keys(unset).length > 0;
    const result =
      !hasSet && !hasUnset
        ? await this.model.findOne(filter)
        : await this.model.findOneAndUpdate(
            filter,
            {
              ...(hasSet ? { $set: set } : {}),
              ...(hasUnset ? { $unset: unset } : {}),
              ...(touchesTools ? { $inc: { toolsRevision: 1 } } : {}),
            },
            { returnDocument: 'after', runValidators: true, ...(touchesTools ? { arrayFilters } : {}) }
          );
    if (result) return result.toJSON();
    if (versionGuards.length > 0 && (await this.findByIdForOwner(id, owner))) throw new McpToolVersionConflictError();
    return null;
  }

  async updateDiscovery(id: string, update: McpDiscoveryUpdate): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const set: Record<string, unknown> = {
      tools: escapeToolSchemas(update.tools),
      toolsFingerprint: update.fingerprint,
      toolsFetchedAt: new Date(),
      toolsDropped: update.dropped ?? 0,
    };
    if (update.detectedTransport !== undefined) set.detectedTransport = update.detectedTransport;
    // Untrusted server strings: truncate rather than fail the whole discovery on a long name.
    if (update.serverInfo !== undefined) {
      set.serverInfo = Object.fromEntries(
        Object.entries(update.serverInfo)
          .filter(([, value]) => typeof value === 'string')
          .map(([key, value]) => [key, (value as string).slice(0, MCP_CONNECTION_LIMITS.serverInfoFieldLength)])
      );
    }
    if (update.markConnected) set.status = 'connected';
    // `null` also matches a document that never had the field, for both guards.
    const revisionFilter = update.expectedRevision === 0 ? { $in: [0, null] } : update.expectedRevision;
    const result = await this.model.findOneAndUpdate(
      {
        _id: id,
        toolsFingerprint: update.expectedFingerprint,
        toolsRevision: revisionFilter,
        ...(update.markConnected ? CONNECTABLE_FILTER : {}),
        ...(update.expectedApiKeyValueEnc !== undefined
          ? { 'auth.kind': 'api_key', 'auth.apiKey.valueEnc': update.expectedApiKeyValueEnc }
          : {}),
      },
      {
        $set: set,
        $inc: { toolsRevision: 1 },
        ...(update.markConnected ? { $unset: { lastError: 1, authChallenge: 1 } } : {}),
      },
      { returnDocument: 'after', runValidators: true }
    );
    return result?.toJSON() ?? null;
  }

  async setApiKey(
    id: string,
    owner: McpConnectionOwner,
    apiKey: McpApiKeyUpdate
  ): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id) || owner.ownerType === 'org') return null;
    const result = await this.model.findOneAndUpdate(
      { _id: id, ownerType: owner.ownerType, ownerKey: owner.ownerKey, 'auth.kind': 'api_key' },
      {
        $set: {
          'auth.apiKey.headerName': apiKey.headerName,
          'auth.apiKey.scheme': apiKey.scheme,
          'auth.apiKey.valueEnc': apiKey.valueEnc,
          'auth.apiKey.last4': apiKey.last4,
        },
      },
      { returnDocument: 'after', runValidators: true }
    );
    return result?.toJSON() ?? null;
  }

  async setOAuthConfig(
    id: string,
    owner: McpConnectionOwner,
    config: McpOAuthConfigUpdate
  ): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id) || owner.ownerType !== 'user') return null;
    const $set: Record<string, unknown> = { 'auth.kind': 'oauth' };
    const $unset: Record<string, 1> = {};
    for (const field of OAUTH_CONFIG_FIELDS) {
      if (config[field] === undefined) $unset[`auth.oauth.${field}`] = 1;
      else $set[`auth.oauth.${field}`] = config[field];
    }
    const result = await this.model.findOneAndUpdate(
      { _id: id, ownerType: 'user', ownerKey: owner.ownerKey, 'auth.kind': { $in: ['none', 'oauth'] } },
      { $set, ...(Object.keys($unset).length > 0 ? { $unset } : {}) },
      { returnDocument: 'after', runValidators: true }
    );
    if (!result) return null;
    // A `none` connection that was `connected` must not stay offered as usable once it is an OAuth one with no token.
    const demoted = await this.model.findOneAndUpdate(
      { _id: id, status: 'connected', 'auth.oauth.hasAccessToken': { $ne: true } },
      { $set: { status: 'pending_auth' } },
      { returnDocument: 'after' }
    );
    return (demoted ?? result).toJSON();
  }

  async setPendingAuth(
    id: string,
    challenge: { resourceMetadataUrl?: string; scope?: string; message: string },
    expectedAccessTokenEnc?: string | null
  ): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const now = new Date();
    const scope = challenge.scope?.slice(0, MCP_CONNECTION_LIMITS.requiredScopeLength);
    // An over-long metadata URL is dropped rather than cut: a truncated URL would point somewhere else.
    const resourceMetadataUrl =
      challenge.resourceMetadataUrl &&
      challenge.resourceMetadataUrl.length <= MCP_CONNECTION_LIMITS.authChallengeUrlLength
        ? challenge.resourceMetadataUrl
        : undefined;
    const result = await this.model.findOneAndUpdate(
      {
        _id: id,
        ...(expectedAccessTokenEnc !== undefined ? { 'auth.oauth.accessTokenEnc': expectedAccessTokenEnc } : {}),
      },
      {
        $set: {
          status: 'pending_auth',
          authChallenge: {
            ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
            ...(scope ? { scope } : {}),
            at: now,
          },
          lastError: {
            code: 'auth_required',
            message: challenge.message.slice(0, MCP_CONNECTION_LIMITS.lastErrorMessageLength),
            at: now,
            ...(scope ? { requiredScope: scope } : {}),
          },
        },
      },
      { returnDocument: 'after', runValidators: true }
    );
    return result?.toJSON() ?? null;
  }

  private async updateForOwner(
    id: string,
    owner: McpConnectionOwner,
    set: Record<string, unknown>
  ): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const result = await this.model.findOneAndUpdate(
      { _id: id, ownerType: owner.ownerType, ownerKey: owner.ownerKey },
      { $set: set },
      { returnDocument: 'after', runValidators: true }
    );
    return result?.toJSON() ?? null;
  }

  setStatus(id: string, status: 'connected' | 'pending_auth'): Promise<IMcpConnectionDocument | null>;
  setStatus(
    id: string,
    status: 'error' | 'needs_reconnect',
    lastError: McpConnectionLastErrorInput,
    expectedApiKeyValueEnc?: string | null,
    expectedAccessTokenEnc?: string | null
  ): Promise<IMcpConnectionDocument | null>;
  async setStatus(
    id: string,
    status: McpConnectionStatus,
    lastError?: McpConnectionLastErrorInput,
    expectedApiKeyValueEnc?: string | null,
    expectedAccessTokenEnc?: string | null
  ): Promise<IMcpConnectionDocument | null> {
    if ((status === 'error' || status === 'needs_reconnect') && !lastError) {
      throw new Error(`setStatus(${status}) requires a lastError`);
    }
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const update =
      status === 'connected'
        ? { $set: { status }, $unset: { lastError: 1 } }
        : {
            $set: {
              status,
              ...(lastError
                ? {
                    lastError: {
                      ...lastError,
                      message: lastError.message.slice(0, MCP_CONNECTION_LIMITS.lastErrorMessageLength),
                      at: new Date(),
                    },
                  }
                : {}),
            },
          };
    const filter: mongoose.QueryFilter<ConnectionDoc> = {
      _id: id,
      ...(status === 'connected' ? CONNECTABLE_FILTER : {}),
      ...(expectedApiKeyValueEnc !== undefined
        ? { 'auth.kind': 'api_key', 'auth.apiKey.valueEnc': expectedApiKeyValueEnc }
        : {}),
      ...(expectedAccessTokenEnc !== undefined ? { 'auth.oauth.accessTokenEnc': expectedAccessTokenEnc } : {}),
    };
    const result = await this.model.findOneAndUpdate(filter, update, { returnDocument: 'after', runValidators: true });
    return result?.toJSON() ?? null;
  }

  async completeRefresh(
    id: string,
    holder: string,
    tokens: McpOAuthTokenUpdate
  ): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const { $set, $unset } = oauthTokenWrite(tokens, ['expiresAt']);
    const result = await this.model.findOneAndUpdate(
      { _id: id, ownerType: 'user', 'auth.kind': 'oauth', 'refreshLease.holder': holder },
      { $set, $unset: { ...$unset, refreshLease: 1 } },
      { returnDocument: 'after' }
    );
    return result?.toJSON() ?? null;
  }

  async setInitialOAuthTokens(
    id: string,
    owner: McpConnectionOwner,
    tokens: McpOAuthTokenUpdate
  ): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id) || owner.ownerType !== 'user') return null;
    // Dropping the lease makes an in-flight refresh of the previous grant fail its holder check
    // instead of overwriting these tokens.
    const { $set, $unset } = oauthTokenWrite(tokens, OAUTH_TOKEN_FIELDS);
    const result = await this.model.findOneAndUpdate(
      { _id: id, ownerType: 'user', ownerKey: owner.ownerKey, 'auth.kind': 'oauth' },
      { $set, $unset: { ...$unset, refreshLease: 1 } },
      { returnDocument: 'after' }
    );
    return result?.toJSON() ?? null;
  }

  async clearOAuthTokens(id: string, owner: McpConnectionOwner): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const result = await this.model.findOneAndUpdate(
      { _id: id, ownerType: owner.ownerType, ownerKey: owner.ownerKey, 'auth.kind': 'oauth' },
      {
        // Status moves in the same write so listForUser never offers a connection with no token.
        $set: { status: 'pending_auth', 'auth.oauth.hasAccessToken': false, 'auth.oauth.hasRefreshToken': false },
        $unset: {
          lastError: 1,
          'auth.oauth.accessTokenEnc': 1,
          'auth.oauth.refreshTokenEnc': 1,
          'auth.oauth.expiresAt': 1,
          'auth.oauth.grantedScope': 1,
          'auth.oauth.tokenIssuer': 1,
          refreshLease: 1,
        },
      },
      { returnDocument: 'after' }
    );
    return result?.toJSON() ?? null;
  }

  /** Every user's calls land on a platform row, so it records at most one use a minute. */
  async markUsed(id: string): Promise<void> {
    if (!mongoose.isObjectIdOrHexString(id)) return;
    const now = new Date();
    const cutoff = new Date(now.getTime() - PLATFORM_LAST_USED_INTERVAL_MS);
    await this.model.updateOne(
      {
        _id: id,
        $or: [{ ownerType: { $ne: 'platform' } }, { lastUsedAt: null }, { lastUsedAt: { $lt: cutoff } }],
      },
      { $set: { lastUsedAt: now } }
    );
  }

  /**
   * Take the refresh lease when it is free or expired. Atomic, so of N concurrent callers exactly
   * one wins. Uses the app clock for `now` and `until` rather than a pipeline update's `$$NOW`, so
   * instances are assumed NTP-synced and the 30 s TTL absorbs ordinary skew.
   */
  async acquireRefreshLease(
    id: string,
    owner: McpConnectionOwner,
    holder: string,
    ttlMs: number = MCP_REFRESH_LEASE_TTL_MS
  ): Promise<McpRefreshLeaseResult> {
    // Owner-scoped like findByIdWithCredentials: a won lease returns the connection's ciphertext.
    if (!mongoose.isObjectIdOrHexString(id) || owner.ownerType !== 'user') return { outcome: 'not_found' };
    const ownerFilter = { _id: id, ownerType: 'user' as const, ownerKey: owner.ownerKey };
    const now = new Date();
    const result = await this.model
      .findOneAndUpdate(
        { ...ownerFilter, $or: [{ refreshLease: null }, { 'refreshLease.until': { $lt: now } }] },
        { $set: { refreshLease: { holder, until: new Date(now.getTime() + ttlMs) } } },
        { returnDocument: 'after' }
      )
      .select(WITH_CREDENTIALS);
    if (result) return { outcome: 'acquired', connection: result.toJSON() };

    const current = await this.model.findOne(ownerFilter, { refreshLease: 1 });
    if (!current) return { outcome: 'not_found' };
    return { outcome: 'held', holder: current.refreshLease?.holder, until: current.refreshLease?.until };
  }

  /** Releases only the caller's own lease, so a holder that overran its TTL cannot free a successor's. */
  async releaseRefreshLease(id: string, holder: string): Promise<boolean> {
    if (!mongoose.isObjectIdOrHexString(id)) return false;
    const result = await this.model.updateOne(
      { _id: id, 'refreshLease.holder': holder },
      { $unset: { refreshLease: 1 } }
    );
    return result.modifiedCount === 1;
  }

  async setNeedsReconnectIfHolder(
    id: string,
    holder: string,
    lastError: McpConnectionLastErrorInput
  ): Promise<IMcpConnectionDocument | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const result = await this.model.findOneAndUpdate(
      { _id: id, 'auth.kind': 'oauth', 'refreshLease.holder': holder },
      {
        $set: {
          status: 'needs_reconnect',
          lastError: {
            ...lastError,
            message: lastError.message.slice(0, MCP_CONNECTION_LIMITS.lastErrorMessageLength),
            at: new Date(),
          },
        },
      },
      { returnDocument: 'after' }
    );
    return result?.toJSON() ?? null;
  }

  async deleteForOwner(id: string, owner: McpConnectionOwner): Promise<boolean> {
    if (!mongoose.isObjectIdOrHexString(id)) return false;
    const result = await this.model.deleteOne({ _id: id, ownerType: owner.ownerType, ownerKey: owner.ownerKey });
    return result.deletedCount === 1;
  }
}

export const mcpConnectionRepository = new McpConnectionRepository(McpConnection);

export default McpConnection;
