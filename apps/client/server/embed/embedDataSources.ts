import {
  BadRequestError,
  EMBED_MAX_DATA_SOURCES,
  isEmbedOfferableTool,
  shouldRediscoverMcpTools,
  type IMcpConnectionDocument,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { generateCustomMcpTools, loadCustomMcpConnections, type CustomMcpToolHost } from '@bike4mind/services/llm';
import { mcpConnectionRepository } from '@bike4mind/database/models/ai/McpConnectionModel';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import {
  evaluateConnectionPolicy,
  resolveCustomMcpContext,
  type CustomMcpContext,
} from '@bike4mind/server-utils/mcpConnections/customMcpAccess';
import { invokeRemoteMcp, type EmbedMcpCaller } from '@bike4mind/server-utils/mcpConnections/invokeRemoteMcp';
import { policyPresetHost } from '@bike4mind/server-utils/mcpConnections/policyPresetHost';
import { discoverConnectionTools } from '@server/mcpConnections/discovery';
import { logEmbedEvent } from './embedEvents';

/**
 * Custom MCP connections bound to an embed key (`IUserApiKey.dataSources`), offered to the embed
 * bubble's model. They run as the key's user (who owns the connections) under the key org's policy
 * alone, and offer only tools a visitor can safely trigger: reviewed, enabled, read-only and never
 * asking for approval. The call path (`invokeRemoteMcp` with `embed`) re-checks all of it.
 */

/** Per embed turn, across every data source tool. */
export const EMBED_DATA_SOURCE_MAX_CALLS = 8;
export const EMBED_DATA_SOURCE_MAX_RESULT_CHARS = 40_000;
export const EMBED_DATA_SOURCE_BUDGET_REACHED =
  'Data source budget reached for this turn. Answer from the results you already have.';

const keyOrgContext = (ownerId: string, organizationId: string | undefined) =>
  resolveCustomMcpContext(ownerId, organizationId ? { organizationIds: [organizationId] } : {});

const policyAllows = (context: CustomMcpContext, connection: IMcpConnectionDocument) =>
  evaluateConnectionPolicy(context, {
    urlHost: connection.urlHost,
    authKind: connection.auth.kind,
    presetRemoteHost: policyPresetHost(connection),
    url: connection.displayUrl,
  });

/**
 * Visitors run the tools with the owner's credentials. OAuth is left out: a refused token refresh
 * would mark the shared connection for reconnect, and a sign-in grant is usually a private account.
 */
const embedUsable = (connection: IMcpConnectionDocument) =>
  connection.enabled && connection.status === 'connected' && connection.auth.kind !== 'oauth';

/**
 * Covers one refresh, not the day: once it succeeds `toolsFetchedAt` stops repeats, and a refresh
 * killed mid-flight (Lambda timeout, 15 min max) must not hide the connection until the day is over.
 */
const REDISCOVER_LOCK_MS = 15 * 60 * 1000;

const requiresApprovalForAll = (context: CustomMcpContext) =>
  context.policies.some(policy => policy.requireApprovalForAll);

/**
 * Refuses a data source list the key cannot use: set by someone other than the key's user, custom
 * connectors off for the key's org, or a connection that is missing, OAuth, off, not connected,
 * blocked by policy or offers no tool a visitor may trigger.
 */
export async function validateEmbedDataSources({
  callerId,
  apiKey,
  ids,
}: {
  callerId: string;
  apiKey: { userId: string; organizationId?: string };
  ids: string[];
}): Promise<void> {
  if (ids.length === 0) return;
  if (callerId !== apiKey.userId) throw new BadRequestError("Only the key's creator can choose its data sources");
  if (ids.length > EMBED_MAX_DATA_SOURCES) {
    throw new BadRequestError(`At most ${EMBED_MAX_DATA_SOURCES} data sources per key`);
  }
  const context = await keyOrgContext(apiKey.userId, apiKey.organizationId);
  if (!context.enabled) throw new BadRequestError('Custom connectors are turned off for this organization');
  for (const id of new Set(ids)) {
    const connection = await mcpConnectionRepository.findByIdForOwner(id, {
      ownerType: 'user',
      ownerKey: apiKey.userId,
    });
    if (!connection) throw new BadRequestError('Data source not found');
    if (connection.auth.kind === 'oauth') {
      throw new BadRequestError(
        `${connection.displayName} signs in with OAuth; only connectors with no sign-in or an API key can be data sources`
      );
    }
    if (!embedUsable(connection)) throw new BadRequestError(`${connection.displayName} is turned off or not connected`);
    const verdict = policyAllows(context, connection);
    if (!verdict.allowed) {
      throw new BadRequestError(
        `${connection.displayName} is not allowed by the organization policy: ${verdict.message}`
      );
    }
    if (!connection.tools.some(tool => isEmbedOfferableTool(tool, requiresApprovalForAll(context)))) {
      throw new BadRequestError(`${connection.displayName} has no reviewed, read-only tool that runs without approval`);
    }
  }
}

/**
 * Refreshes a connection's tools at most once a day across all embed traffic. A changed or new
 * tool comes back pending review and disabled (mergeDiscoveredTools), so it stops being offered
 * until the owner reviews it. A turn that finds another turn's refresh still running gets `null`
 * (omit the connection), since the stored list may still approve a tool the server changed; so does
 * a failed lock check. A refresh failure keeps the stored list for this turn and frees the lock so the next turn retries.
 */
async function rediscoverIfDue(
  connection: IMcpConnectionDocument,
  ownerId: string,
  context: CustomMcpContext,
  embed: EmbedMcpCaller,
  logger: Pick<Logger, 'warn'>
): Promise<IMcpConnectionDocument | null> {
  if (!shouldRediscoverMcpTools(connection)) return connection;
  const lockKey = `embed-mcp-rediscover:${connection.id}`;
  let claimed = false;
  try {
    ({ success: claimed } = await cacheRepository.tryIncrementWithinLimitFixedWindow(lockKey, 1, REDISCOVER_LOCK_MS));
    if (!claimed) {
      const fresh = await mcpConnectionRepository.findByIdForOwner(connection.id, {
        ownerType: 'user',
        ownerKey: ownerId,
      });
      const done = fresh && !shouldRediscoverMcpTools(fresh) && embedUsable(fresh);
      return done && policyAllows(context, fresh).allowed ? fresh : null;
    }
    const outcome = await discoverConnectionTools(connection.id, ownerId, { context, embed });
    if (outcome.changed.length > 0 || outcome.added.length > 0) {
      logger.warn('[EMBED_CHAT] Data source tools changed; they wait for the owner to review them', {
        keyId: embed.keyId,
        connectionId: connection.id,
        changed: outcome.changed.length,
        added: outcome.added.length,
      });
    }
    return outcome.connection;
  } catch (error) {
    logger.warn('[EMBED_CHAT] Data source tool refresh failed', {
      keyId: embed.keyId,
      connectionId: connection.id,
      error: error instanceof Error ? error.message : String(error),
    });
    if (!claimed) return null;
    await cacheRepository.deleteByKey(lockKey).catch(() => undefined);
    return connection;
  }
}

/**
 * The tool host for one embed turn. `listConnections` takes the key's user id (the connections'
 * owner), never the visitor's; a bound connection that is missing, OAuth, off, not connected or
 * blocked is skipped and logged.
 */
export function createEmbedMcpToolHost({
  keyId,
  organizationId,
  sessionId,
  clientIp,
  dataSources,
  logger,
}: {
  keyId: string;
  organizationId?: string;
  sessionId?: string;
  clientIp?: string;
  dataSources: string[];
  logger: Pick<Logger, 'warn'>;
}): CustomMcpToolHost {
  const embed: EmbedMcpCaller = { keyId, ...(sessionId ? { sessionId } : {}), ...(clientIp ? { clientIp } : {}) };
  let context: Promise<CustomMcpContext> | undefined;
  const contextFor = (ownerId: string) => (context ??= keyOrgContext(ownerId, organizationId));

  return {
    async listConnections(ownerId) {
      const resolved = await contextFor(ownerId);
      if (!resolved.enabled) return [];
      const approvalForAll = requiresApprovalForAll(resolved);
      const offers = [];
      for (const id of dataSources.slice(0, EMBED_MAX_DATA_SOURCES)) {
        const stored = await mcpConnectionRepository.findByIdForOwner(id, { ownerType: 'user', ownerKey: ownerId });
        if (!stored || !embedUsable(stored) || !policyAllows(resolved, stored).allowed) {
          logger.warn('[EMBED_CHAT] Skipping a data source that is missing, off or blocked', {
            keyId,
            connectionId: id,
          });
          continue;
        }
        const connection = await rediscoverIfDue(stored, ownerId, resolved, embed, logger);
        if (!connection) {
          logger.warn('[EMBED_CHAT] Skipping a data source whose tools are being refreshed', {
            keyId,
            connectionId: id,
          });
          continue;
        }
        offers.push({
          connectionId: connection.id,
          slug: connection.slug,
          displayName: connection.displayName,
          urlHost: connection.urlHost,
          allowWriteTools: false,
          requireApprovalForAll: approvalForAll,
          tools: connection.tools.filter(tool => isEmbedOfferableTool(tool, approvalForAll)),
        });
      }
      return offers;
    },

    async callTool({ connectionId, userId, toolName, args }) {
      if (!dataSources.includes(connectionId)) throw new BadRequestError('Not a data source of this embed key');
      return invokeRemoteMcp(
        { action: 'callTool', connectionId, userId, toolName, args, requireReadOnly: true },
        { context: await contextFor(userId), embed }
      );
    },
  };
}

type BudgetedTool = {
  toolSchema: { name: string };
  toolFn: (parameters?: unknown, apiKey?: string) => Promise<string>;
};

/**
 * Shares one per-turn budget across the given tools: at most `maxCalls` calls and at most
 * `maxResultChars` of results (the first result always counts). Calls are counted before they run, so
 * calls a model fires in parallel in one round cannot all slip past it. `onCall` sees every outcome.
 */
export function withEmbedToolBudget<T extends BudgetedTool>(
  tools: T[],
  {
    maxCalls = EMBED_DATA_SOURCE_MAX_CALLS,
    maxResultChars = EMBED_DATA_SOURCE_MAX_RESULT_CHARS,
    onCall,
  }: {
    maxCalls?: number;
    maxResultChars?: number;
    onCall?: (toolName: string, outcome: 'ok' | 'error' | 'budget') => void;
  } = {}
): T[] {
  let calls = 0;
  let chars = 0;
  return tools.map(tool => ({
    ...tool,
    toolFn: async (parameters?: unknown, apiKey?: string) => {
      if (calls >= maxCalls || chars >= maxResultChars) {
        onCall?.(tool.toolSchema.name, 'budget');
        return EMBED_DATA_SOURCE_BUDGET_REACHED;
      }
      calls += 1;
      try {
        const result = await tool.toolFn(parameters, apiKey);
        // Parallel calls all pass the check above; refusing here keeps the total a hard cap. A result is
        // dropped whole, never cut, since a cut JSON result is invalid.
        if (chars > 0 && chars + result.length > maxResultChars) {
          onCall?.(tool.toolSchema.name, 'budget');
          return EMBED_DATA_SOURCE_BUDGET_REACHED;
        }
        chars += result.length;
        onCall?.(tool.toolSchema.name, 'ok');
        return result;
      } catch (error) {
        onCall?.(tool.toolSchema.name, 'error');
        throw error;
      }
    },
  }));
}

/** Most data source tools offered in one embed turn, across all bound connections. */
const EMBED_MAX_DATA_SOURCE_TOOLS = 20;

/**
 * The embed turn's data source tools, budgeted and logged per call; `[]` on any failure, so the
 * turn still runs without them. Built outside buildSharedTools on purpose: their results are then
 * never recorded into the turn's UrlProvenance, so a URL a data source returns does not become
 * fetchable by web_fetch.
 */
export async function buildEmbedDataSourceTools({
  keyId,
  ownerId,
  organizationId,
  sessionId,
  clientIp,
  dataSources,
  logger,
}: {
  keyId: string;
  /** The key's user, who owns the bound connections. */
  ownerId: string;
  organizationId?: string;
  sessionId?: string;
  clientIp?: string;
  dataSources: string[];
  logger: Pick<Logger, 'warn' | 'info'>;
}): Promise<ICompletionOptionTools[]> {
  try {
    const host = createEmbedMcpToolHost({ keyId, organizationId, sessionId, clientIp, dataSources, logger });
    const connections = await loadCustomMcpConnections(host, ownerId, logger, EMBED_MAX_DATA_SOURCE_TOOLS);
    const connectionOf = new Map<string, string>();
    const tools = connections.flatMap(connection =>
      generateCustomMcpTools(connection, { userId: ownerId, host }).map(tool => {
        connectionOf.set(tool.toolSchema.name, connection.connectionId);
        return tool;
      })
    );
    return withEmbedToolBudget(tools, {
      onCall: (toolName, outcome) =>
        logEmbedEvent(logger, {
          event: 'data_source_call',
          keyId,
          ...(sessionId ? { sessionId } : {}),
          connectionId: connectionOf.get(toolName) ?? '',
          toolName,
          outcome,
        }),
    });
  } catch (error) {
    logger.warn('[EMBED_CHAT] Could not load data sources; running without them', {
      keyId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
