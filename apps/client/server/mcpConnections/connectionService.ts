import { randomUUID } from 'crypto';
import {
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  INTEGRATION_CATALOG,
  MCP_CONNECTION_LIMITS,
  McpConnectionCapError,
  McpConnectionSlugConflictError,
  NotFoundError,
  TooManyRequestsError,
  getMcpPresetHost,
  isValidMcpConnectionSlug,
  toMcpApiKeyLast4,
  toMcpConnectionPublic,
  toMcpPlatformConnectionMemberView,
  type IMcpConnectionAuth,
  type IMcpConnectionDocument,
  type IMcpConnectionPublic,
  type IMcpConnectionSummary,
  type McpConnectionLastErrorInput,
  type McpConnectionListEntry,
  type McpConnectionOwner,
  type McpToolSettingsUpdate,
  workingOrganizationId,
} from '@bike4mind/common';
import { mcpConnectionRepository } from '@bike4mind/database/models/ai/McpConnectionModel';
import { RemoteMcpError } from '@bike4mind/mcp/remote';
import { IntegrationAuditLogger } from '@bike4mind/server-utils/integrations/integrationAuditLogger';
import { encryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
import type {
  McpConnectionApiKeyBody,
  McpConnectionCreateBody,
  McpConnectionPatchBody,
} from '@server/validators/mcpConnectionValidators';
import { prepareConnectionUrl } from './connectionUrl';
import {
  evaluateConnectionPolicy,
  resolveCustomMcpContext,
  type CustomMcpContext,
} from '@bike4mind/server-utils/mcpConnections/customMcpAccess';
import { presetClientFor } from '@bike4mind/server-utils/mcpConnections/oauth/presetClients';
import { policyPresetHost } from '@bike4mind/server-utils/mcpConnections/policyPresetHost';
import { cleanMcpToolText } from '@bike4mind/server-utils/mcpConnections/toolDiscovery';
import { discoverConnectionTools, type DiscoveryOutcome } from './discovery';
import { revokeConnectionGrant } from './oauth/revoke';
import {
  CustomMcpPolicyBlockedError,
  CustomMcpUnavailableError,
  describeRemoteMcpError,
  type InvokeRemoteMcpOptions,
} from '@bike4mind/server-utils/mcpConnections/invokeRemoteMcp';
import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'connectionService' } });

/**
 * The custom MCP connection operations behind pages/api/mcp-connections/** and
 * pages/api/admin/mcp-connections/**. Every operation is owner-scoped. The user routes pass the
 * calling user, so another user's id, or a platform connector's, reads as not found; the admin
 * routes pass `PLATFORM_MCP_OWNER`, and the actor is then the acting admin.
 */

export interface ConnectionActor {
  id: string;
  /**
   * The selected org pointer; stamped on a new connection only when the user is a member. On
   * `req.user` this is the user document's ObjectId, not a string.
   */
  organizationId?: string | { toString(): string } | null;
}

export const userOwner = (userId: string): McpConnectionOwner => ({ ownerType: 'user', ownerKey: userId });

export function audit(
  actor: ConnectionActor,
  action: string,
  // A refused create has no id or slug yet.
  connection: Pick<IMcpConnectionDocument, 'urlHost'> &
    Partial<Pick<IMcpConnectionDocument, 'id' | 'slug' | 'ownerType'>>,
  extra: Record<string, unknown> = {}
): IntegrationAuditLogger {
  return IntegrationAuditLogger.create({
    entityType: 'mcp_connection',
    integrationName: 'custom_mcp',
    action,
    requestId: randomUUID().split('-')[0]!,
    userId: actor.id,
    metadata: {
      connectionId: connection.id,
      host: connection.urlHost,
      slug: connection.slug,
      ownerType: connection.ownerType,
      ...extra,
    },
  });
}

function policyVerdictFor(context: CustomMcpContext, connection: IMcpConnectionDocument | IMcpConnectionSummary) {
  return evaluateConnectionPolicy(context, {
    urlHost: connection.urlHost,
    authKind: connection.auth?.kind ?? 'none',
    presetRemoteHost: policyPresetHost(connection),
    url: connection.displayUrl,
  });
}

/** The client view with the status the current policy implies (`blocked_by_policy` when it denies). */
export function toPublicView(
  context: CustomMcpContext,
  connection: IMcpConnectionDocument | IMcpConnectionSummary
): IMcpConnectionPublic {
  return toMcpConnectionPublic(connection, policyVerdictFor(context, connection));
}

const SLUG_MAX = 20;
const SLUG_SUFFIX_ATTEMPTS = 9;

/**
 * A slug from the display name, else the host's first label: lowercase ASCII, single underscores,
 * a leading letter, room left for a `_N` suffix. Reserved or empty results fall back.
 */
export function deriveMcpConnectionSlug(displayName: string, urlHost: string): string {
  const fromText = (text: string): string => {
    let slug = text
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^[^a-z]+/, '')
      .slice(0, SLUG_MAX - 3)
      .replace(/_+$/, '');
    if (slug.length === 1) slug = `${slug}_mcp`;
    return slug;
  };
  for (const candidate of [fromText(displayName), fromText(urlHost.split('.')[0] ?? '')]) {
    if (isValidMcpConnectionSlug(candidate)) return candidate;
    const custom = `${candidate}_custom`.slice(0, SLUG_MAX - 3).replace(/_+$/, '');
    if (candidate && isValidMcpConnectionSlug(custom)) return custom;
  }
  return 'connector';
}

/** The tool-text cleaning (control and invisible characters, markup, whitespace runs); empty means none. */
const cleanConnectionDescription = (raw: string): string =>
  cleanMcpToolText(raw, MCP_CONNECTION_LIMITS.descriptionLength);

function buildAuth(body: McpConnectionCreateBody['auth']): IMcpConnectionAuth {
  if (body.kind === 'none') return { kind: 'none' };
  // No `oauth` subdocument yet: the start route discovers and writes it, and the 401 probe records the challenge.
  if (body.kind === 'oauth') return { kind: 'oauth' };
  const valueEnc = encryptToken(body.value);
  if (!valueEnc) throw new Error('API key encryption returned nothing');
  return {
    kind: 'api_key',
    apiKey: { headerName: body.headerName, scheme: body.scheme, valueEnc, last4: toMcpApiKeyLast4(body.value) },
  };
}

/**
 * What a failed probe means when the failure is operational rather than remote: the audit code
 * (the real reason) and what to store on the connection, if anything. Undefined for a programmer
 * error, which the probe rethrows.
 */
function operationalProbeFailure(
  error: unknown
): { auditCode: string; lastError?: McpConnectionLastErrorInput } | undefined {
  if (error instanceof NotFoundError) return { auditCode: 'not_found' };
  if (error instanceof CustomMcpPolicyBlockedError) {
    return { auditCode: 'policy_blocked', lastError: { code: 'policy_blocked', message: error.message } };
  }
  if (error instanceof TooManyRequestsError) {
    return {
      auditCode: 'rate_limited',
      lastError: { code: 'rate_limited', message: 'Too many calls to this server; try again in a minute' },
    };
  }
  if (error instanceof CustomMcpUnavailableError) {
    return { auditCode: 'circuit_open', lastError: { code: 'circuit_open', message: error.message } };
  }
  if (error instanceof ConflictError) {
    const code = typeof error.additionalInfo?.code === 'string' ? error.additionalInfo.code : 'conflict';
    return {
      auditCode: code,
      lastError: { code: 'discovery_failed', message: 'The tools changed while they were being read; refresh them' },
    };
  }
  // Mongoose validation or cast failure while storing what the server listed.
  if (error instanceof Error && (error.name === 'ValidationError' || error.name === 'CastError')) {
    return {
      auditCode: 'validation_failed',
      lastError: { code: 'discovery_failed', message: 'The server listed tools that could not be stored' },
    };
  }
  return undefined;
}

/**
 * Probe and discover. Runs after the connection is already written, so no operational failure is
 * an error for the caller: a remote failure is already recorded on the connection, and any other
 * (policy, rate limit, breaker, discovery conflict, storage validation) is recorded here with the
 * real code in the audit. Only programmer errors are rethrown.
 */
async function probe(
  owner: McpConnectionOwner,
  actor: ConnectionActor,
  connection: IMcpConnectionDocument,
  options: InvokeRemoteMcpOptions,
  expectedApiKeyValueEnc?: string
): Promise<void> {
  const probeAudit = audit(actor, 'probe_result', connection);
  try {
    const outcome = await discoverConnectionTools(connection.id, actor.id, options, owner);
    probeAudit.success({ toolCount: outcome.connection.tools.length });
  } catch (error) {
    if (error instanceof RemoteMcpError) {
      probeAudit.failure(error.code);
      return;
    }
    const failure = operationalProbeFailure(error);
    if (!failure) {
      probeAudit.failure('internal_error');
      throw error;
    }
    probeAudit.failure(failure.auditCode);
    if (!failure.lastError) return;
    try {
      if (expectedApiKeyValueEnc !== undefined) {
        await mcpConnectionRepository.setStatus(connection.id, 'error', failure.lastError, expectedApiKeyValueEnc);
      } else {
        await mcpConnectionRepository.setStatus(connection.id, 'error', failure.lastError);
      }
    } catch (statusError) {
      logger.warn('[connectionService] Could not record the probe failure', {
        connectionId: connection.id,
        error: statusError,
      });
    }
  }
}

export function assertPolicyAllows(
  actor: ConnectionActor,
  context: CustomMcpContext,
  connection: Pick<IMcpConnectionDocument, 'urlHost'> &
    Partial<Pick<IMcpConnectionDocument, 'id' | 'slug' | 'presetId' | 'ownerType'>>,
  authKind: IMcpConnectionAuth['kind'],
  url: string,
  action: string
): void {
  // The preset host comes from the catalog entry the stored `presetId` names, never from the request.
  const verdict = evaluateConnectionPolicy(context, {
    urlHost: connection.urlHost,
    authKind,
    presetRemoteHost: policyPresetHost(connection),
    url,
  });
  if (verdict.allowed) return;
  audit(actor, action, connection, { policyVerdict: verdict.reason }).failure('policy_blocked');
  throw new ForbiddenError(verdict.message, { code: 'policy_blocked', reason: verdict.reason });
}

/**
 * Validates, policy-checks and stores a connection (a user's within their cap), then probes it: a
 * 200 is `connected` with its tools pending review, a 401 on an unauthenticated connection is
 * `pending_auth` with the challenge kept for OAuth, anything else is `error` with a readable reason.
 */
export async function createConnection(
  owner: McpConnectionOwner,
  actor: ConnectionActor,
  context: CustomMcpContext,
  body: McpConnectionCreateBody,
  options: InvokeRemoteMcpOptions = {}
): Promise<IMcpConnectionPublic> {
  const prepared = prepareConnectionUrl(body.url, context.network);
  // A preset connects to its own server only, with the sign-in its catalog entry declares: a body
  // naming a preset with another host or auth kind is refused before the policy runs, so a preset id
  // can never carry a custom URL past `presets_only`.
  if (body.presetId && getMcpPresetHost(body.presetId) !== prepared.urlHost) {
    audit(actor, 'connection_created', { urlHost: prepared.urlHost }).failure('preset_host_mismatch');
    throw new BadRequestError('This URL is not the server of the chosen connector preset', {
      code: 'preset_host_mismatch',
    });
  }
  if (body.presetId && INTEGRATION_CATALOG[body.presetId].remoteMcp?.auth !== body.auth.kind) {
    audit(actor, 'connection_created', { urlHost: prepared.urlHost }).failure('preset_auth_mismatch');
    throw new BadRequestError('The chosen connector preset needs a different sign-in method', {
      code: 'preset_auth_mismatch',
    });
  }
  // Without a saved client nobody could finish signing in, so the gallery shows the preset as planned.
  if (body.presetId && body.auth.kind === 'oauth' && !(await presetClientFor(body.presetId))) {
    audit(actor, 'connection_created', { urlHost: prepared.urlHost }).failure('preset_not_configured');
    throw new BadRequestError('This integration is not set up yet', { code: 'preset_not_configured' });
  }
  assertPolicyAllows(
    actor,
    context,
    { urlHost: prepared.urlHost, presetId: body.presetId, ownerType: owner.ownerType },
    body.auth.kind,
    prepared.url,
    'connection_created'
  );

  const forUser = owner.ownerType === 'user';
  const organizationId = forUser
    ? workingOrganizationId({
        // String() first: the membership ids are strings, so an ObjectId pointer never matched them.
        selectedOrgId: actor.organizationId ? String(actor.organizationId) : null,
        memberOrgIds: context.organizationIds,
      })
    : undefined;
  const description = cleanConnectionDescription(body.description ?? '');
  const base = {
    ...owner,
    userId: actor.id,
    ...(organizationId ? { organizationId } : {}),
    ...(body.presetId ? { presetId: body.presetId } : {}),
    displayName: body.displayName,
    ...(description ? { description } : {}),
    urlEnc: prepared.urlEnc,
    displayUrl: prepared.displayUrl,
    urlHost: prepared.urlHost,
    transport: body.transport,
    auth: buildAuth(body.auth),
    status: 'pending_auth' as const,
    tools: [],
    enabled: true,
  };

  // An explicit slug is the user's choice and conflicts with a 409; a derived one takes a suffix.
  const derived = deriveMcpConnectionSlug(body.displayName, prepared.urlHost);
  // A user connection sharing a platform connector's slug would hide that connector from its owner.
  const reserved = new Set(forUser ? await mcpConnectionRepository.listPlatformSlugs() : []);
  if (body.slug && reserved.has(body.slug)) throw new McpConnectionSlugConflictError(body.slug);
  const candidates = body.slug
    ? [body.slug]
    : [derived, ...Array.from({ length: SLUG_SUFFIX_ATTEMPTS - 1 }, (_, i) => `${derived}_${i + 2}`)].filter(
        slug => !reserved.has(slug)
      );
  let created: IMcpConnectionDocument | undefined;
  for (const slug of candidates) {
    try {
      created = forUser
        ? await mcpConnectionRepository.createWithinUserCap({ ...base, slug }, context.maxConnectionsPerUser)
        : await mcpConnectionRepository.create({ ...base, slug });
      break;
    } catch (error) {
      if (error instanceof McpConnectionCapError) {
        audit(actor, 'connection_created', { urlHost: prepared.urlHost }).failure('connection_limit');
      }
      if (!(error instanceof McpConnectionSlugConflictError) || slug === candidates[candidates.length - 1]) throw error;
    }
  }
  if (!created) throw new ConflictError('Could not pick a free slug', { code: 'slug_conflict' });

  audit(actor, 'connection_created', created, { authKind: body.auth.kind }).success();
  await probe(owner, actor, created, { ...options, context }, base.auth.apiKey?.valueEnc);
  const reloaded = await mcpConnectionRepository.findByIdForOwner(created.id, owner);
  if (!reloaded) throw new NotFoundError('Connection not found');
  return toPublicView(context, reloaded);
}

export const createUserConnection = (
  actor: ConnectionActor,
  context: CustomMcpContext,
  body: McpConnectionCreateBody,
  options: InvokeRemoteMcpOptions = {}
): Promise<IMcpConnectionPublic> => createConnection(userOwner(actor.id), actor, context, body, options);

/**
 * The user's own connections in full, then each switched-on platform connector as its member view.
 * A platform connector whose slug the user holds is left out, as it is when tools are built.
 */
export async function listUserConnections(
  actor: ConnectionActor,
  context: CustomMcpContext
): Promise<McpConnectionListEntry[]> {
  const [connections, platform] = await Promise.all([
    mcpConnectionRepository.listAllForUser(actor.id),
    mcpConnectionRepository.listPlatform(),
  ]);
  const held = new Set(connections.map(connection => connection.slug));
  return [
    ...connections.map(connection => toPublicView(context, connection)),
    ...platform
      .filter(connection => connection.enabled && !held.has(connection.slug))
      .map(connection => toMcpPlatformConnectionMemberView(connection, policyVerdictFor(context, connection))),
  ];
}

/** Every platform connector in full, for the admin routes. */
export async function listPlatformConnections(context: CustomMcpContext): Promise<IMcpConnectionPublic[]> {
  const connections = await mcpConnectionRepository.listPlatform();
  return connections.map(connection => toPublicView(context, connection));
}

export async function getConnection(
  owner: McpConnectionOwner,
  context: CustomMcpContext,
  id: string
): Promise<IMcpConnectionPublic> {
  const connection = await mcpConnectionRepository.findByIdForOwner(id, owner);
  if (!connection) throw new NotFoundError('Connection not found');
  return toPublicView(context, connection);
}

export const getUserConnection = (
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string
): Promise<IMcpConnectionPublic> => getConnection(userOwner(actor.id), context, id);

/**
 * Rename, describe, enable or disable, and save a tool review, in one write. Enabling a tool that
 * is pending review counts as reviewing it (it becomes `active`) unless the entry says otherwise.
 * Each tool entry names the `versionHash` it reviewed: an unknown tool is a 400 and a tool that
 * changed since is a 409, and either way nothing is written. The description never touches a tool.
 */
export async function updateConnection(
  owner: McpConnectionOwner,
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string,
  body: McpConnectionPatchBody
): Promise<IMcpConnectionPublic> {
  const current = await mcpConnectionRepository.findByIdForOwner(id, owner);
  if (!current) throw new NotFoundError('Connection not found');

  let settings: McpToolSettingsUpdate[] | undefined;
  if (body.tools !== undefined) {
    const known = new Set((current.tools ?? []).map(tool => tool.name));
    const unknown = body.tools.filter(entry => !known.has(entry.name)).length;
    if (unknown > 0) {
      throw new BadRequestError(`${unknown} of the reviewed tools are not on this connection`, {
        code: 'unknown_tool',
      });
    }
    settings = body.tools.map(entry =>
      entry.enabled === true && entry.state === undefined ? { ...entry, state: 'active' } : entry
    );
  }

  const description = body.description === undefined ? undefined : cleanConnectionDescription(body.description);
  const connection = await mcpConnectionRepository.updateSettings(id, owner, {
    ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
    ...(settings ? { tools: settings } : {}),
  });
  if (!connection) throw new NotFoundError('Connection not found');
  if (description !== undefined && description !== (current.description ?? '')) {
    audit(actor, 'description_changed', connection, { descriptionLength: description.length }).success();
  }
  if (body.enabled !== undefined) {
    audit(actor, body.enabled ? 'connection_enabled' : 'connection_disabled', connection).success();
  }
  if (settings) audit(actor, 'tool_review_saved', connection, { toolCount: settings.length }).success();
  return toPublicView(context, connection);
}

export const updateUserConnection = (
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string,
  body: McpConnectionPatchBody
): Promise<IMcpConnectionPublic> => updateConnection(userOwner(actor.id), actor, context, id, body);

export interface RefreshResult {
  connection: IMcpConnectionPublic;
  discovery: { added: string[]; changed: string[]; removed: string[]; dropped: number };
}

export async function refreshConnectionTools(
  owner: McpConnectionOwner,
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string,
  options: InvokeRemoteMcpOptions = {}
): Promise<RefreshResult> {
  const connection = await mcpConnectionRepository.findByIdForOwner(id, owner);
  if (!connection) throw new NotFoundError('Connection not found');
  assertPolicyAllows(actor, context, connection, connection.auth.kind, connection.displayUrl, 'tools_refresh');
  let outcome: DiscoveryOutcome;
  try {
    outcome = await discoverConnectionTools(id, actor.id, { ...options, context }, owner);
  } catch (error) {
    // Already recorded on the connection; the caller re-reads it for the new status.
    if (error instanceof RemoteMcpError) {
      throw new BadGatewayError(describeRemoteMcpError(error, connection.auth.kind), { code: error.code });
    }
    throw error;
  }
  const { added, changed, removed, dropped } = outcome;
  return { connection: toPublicView(context, outcome.connection), discovery: { added, changed, removed, dropped } };
}

export const refreshUserConnectionTools = (
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string,
  options: InvokeRemoteMcpOptions = {}
): Promise<RefreshResult> => refreshConnectionTools(userOwner(actor.id), actor, context, id, options);

/** Replaces the API key (write-only; only `last4` comes back), then re-probes with it. */
export async function rotateConnectionApiKey(
  owner: McpConnectionOwner,
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string,
  body: McpConnectionApiKeyBody,
  options: InvokeRemoteMcpOptions = {}
): Promise<IMcpConnectionPublic> {
  const connection = await mcpConnectionRepository.findByIdForOwner(id, owner);
  if (!connection) throw new NotFoundError('Connection not found');
  const current = connection.auth.apiKey;
  if (connection.auth.kind !== 'api_key' || !current) {
    throw new ConflictError('This connection does not use an API key', { code: 'not_api_key' });
  }
  assertPolicyAllows(actor, context, connection, 'api_key', connection.displayUrl, 'api_key_rotated');
  const valueEnc = encryptToken(body.value);
  if (!valueEnc) throw new BadRequestError('API key is required');
  const rotated = await mcpConnectionRepository.setApiKey(id, owner, {
    headerName: body.headerName ?? current.headerName,
    scheme: body.scheme ?? current.scheme ?? 'Bearer',
    valueEnc,
    last4: toMcpApiKeyLast4(body.value),
  });
  if (!rotated) throw new NotFoundError('Connection not found');
  audit(actor, 'api_key_rotated', rotated).success();

  await probe(owner, actor, rotated, { ...options, context }, valueEnc);
  const reloaded = await mcpConnectionRepository.findByIdForOwner(id, owner);
  if (!reloaded) throw new NotFoundError('Connection not found');
  return toPublicView(context, reloaded);
}

export const rotateUserConnectionApiKey = (
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string,
  body: McpConnectionApiKeyBody,
  options: InvokeRemoteMcpOptions = {}
): Promise<IMcpConnectionPublic> => rotateConnectionApiKey(userOwner(actor.id), actor, context, id, body, options);

/**
 * Owner-scoped delete; open even with connectors switched off, so a user can always clean up.
 * Resolves what the deleted connection was called, for the caller's own audit entry.
 */
export async function deleteConnection(
  owner: McpConnectionOwner,
  actor: ConnectionActor,
  id: string
): Promise<Pick<IMcpConnectionDocument, 'id' | 'slug' | 'displayName' | 'urlHost'>> {
  const connection = await mcpConnectionRepository.findByIdWithCredentials(id, owner);
  if (!connection) throw new NotFoundError('Connection not found');
  await revokeRemoteGrant(actor, connection);
  if (!(await mcpConnectionRepository.deleteForOwner(id, owner))) throw new NotFoundError('Connection not found');
  audit(actor, 'disconnected', connection).success();
  const { slug, displayName, urlHost } = connection;
  return { id: connection.id, slug, displayName, urlHost };
}

export async function deleteUserConnection(actor: ConnectionActor, id: string): Promise<void> {
  await deleteConnection(userOwner(actor.id), actor, id);
}

/**
 * Revokes an OAuth grant at the authorization server (RFC 7009, best effort and logged, so it never
 * blocks the caller). Nothing to revoke for `none` and `api_key` connections; an API key is the
 * user's to revoke at the vendor.
 */
async function revokeRemoteGrant(actor: ConnectionActor, connection: IMcpConnectionDocument): Promise<void> {
  if (connection.auth.kind !== 'oauth') return;
  try {
    const { network } = await resolveCustomMcpContext(actor.id);
    await revokeConnectionGrant(connection, network);
  } catch {
    logger.warn('[connectionService] Could not revoke the grant of the connection', { connectionId: connection.id });
  }
}

/** Revokes the grant and clears the tokens: the connection goes back to waiting for sign-in. */
export async function disconnectUserConnectionOAuth(
  actor: ConnectionActor,
  context: CustomMcpContext,
  id: string
): Promise<IMcpConnectionPublic> {
  const owner = userOwner(actor.id);
  const connection = await mcpConnectionRepository.findByIdWithCredentials(id, owner);
  if (!connection) throw new NotFoundError('Connection not found');
  if (connection.auth.kind !== 'oauth') {
    throw new ConflictError('This connection does not use OAuth sign-in', { code: 'not_oauth' });
  }
  await revokeConnectionGrant(connection, context.network);
  const cleared = await mcpConnectionRepository.clearOAuthTokens(id, owner);
  if (!cleared) throw new NotFoundError('Connection not found');
  audit(actor, 'oauth_disconnected', cleared).success();
  return toPublicView(context, cleared);
}
