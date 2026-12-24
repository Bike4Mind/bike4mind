import {
  COMPOSIO_INTEGRATIONS,
  requiresMcpConnectionToolApproval,
  type ComposioIntegration,
  type IMcpConnectionToolAnnotations,
} from '@bike4mind/common';
import {
  isCustomToolOffered,
  type CustomMcpConnectionOffer,
  type CustomMcpOfferedTool,
  type CustomMcpToolCallResult,
  type CustomMcpToolHost,
} from '@bike4mind/services/llm';
import { Logger } from '@bike4mind/observability';
import { resolveCustomMcpContext, type CustomMcpContext } from '../../mcpConnections/customMcpAccess';
import { getComposioConfig } from './composioConfig';
import { ComposioClient, type ComposioTool } from './composioClient';

/** Connection ids and tool namespaces start with `_`, which user connector slugs cannot. */
export const COMPOSIO_CONNECTION_PREFIX = '_composio_';
const COMPOSIO_URL_HOST = 'backend.composio.dev';

export const composioConnectionId = (integration: Pick<ComposioIntegration, 'id'>) =>
  `${COMPOSIO_CONNECTION_PREFIX}${integration.id}`;

export const isComposioConnectionId = (connectionId: string) => connectionId.startsWith(COMPOSIO_CONNECTION_PREFIX);

const ACTIVE = 'ACTIVE';

/** Composio's best-effort tags, as MCP annotations. No read-only tag leaves the tool a write. */
export function composioAnnotations(tags: readonly string[]): IMcpConnectionToolAnnotations {
  return {
    ...(tags.includes('readOnlyHint') ? { readOnlyHint: true } : {}),
    ...(tags.includes('destructiveHint') ? { destructiveHint: true } : {}),
    ...(tags.includes('idempotentHint') ? { idempotentHint: true } : {}),
  };
}

const toOfferedTool = (tool: ComposioTool): CustomMcpOfferedTool => ({
  name: tool.slug,
  description: tool.description,
  inputSchema: tool.inputParameters,
  annotations: composioAnnotations(tool.tags),
  approval: 'default',
  state: 'active',
  enabled: true,
  descriptionRawHash: '',
  firstSeenAt: new Date(0),
});

interface LoadedOffers {
  client: ComposioClient;
  sessionId: string;
  offers: CustomMcpConnectionOffer[];
}

/** Composio apps are hosted by Composio, so only the fully open mode admits them. */
export const isComposioBlockedByOrgPolicy = (context: Pick<CustomMcpContext, 'policies' | 'disabledReason'>) =>
  context.disabledReason === 'org_policy_invalid' || context.policies.some(policy => policy.mode !== 'any');

/**
 * The user's offers for toolkits they hold an ACTIVE account in, limited to the catalog allowlist,
 * inside a Composio session scoped to the same tools. Null when Composio is off or an org policy is
 * not `any` or unreadable.
 */
async function loadOffers(userId: string, only?: ComposioIntegration): Promise<LoadedOffers | null> {
  const config = await getComposioConfig();
  if (!config) return null;
  const context = await resolveCustomMcpContext(userId);
  if (isComposioBlockedByOrgPolicy(context)) return null;
  const candidates = only
    ? config.enabledIntegrations.filter(integration => integration.id === only.id)
    : config.enabledIntegrations;
  if (candidates.length === 0) return null;
  const client = new ComposioClient(config.apiKey);
  const accounts = await client.listConnectedAccounts(userId, {
    toolkits: candidates.map(i => i.composio.toolkit),
    statuses: [ACTIVE],
  });
  const connected = candidates.filter(i => accounts.some(account => account.toolkit === i.composio.toolkit));
  if (connected.length === 0) return null;

  const sessionId = await client.createSession(userId, {
    toolkits: connected.map(i => i.composio.toolkit),
    tools: Object.fromEntries(connected.map(i => [i.composio.toolkit, i.composio.tools])),
  });
  const tools = await client.listSessionTools(sessionId);
  const allowWriteTools = context.policies.every(policy => policy.allowWriteTools);
  const requireApprovalForAll = context.policies.some(policy => policy.requireApprovalForAll);
  const offers = connected.flatMap(integration => {
    const allowed = new Set(integration.composio.tools);
    const offered = tools
      .filter(tool => allowed.has(tool.slug) && (!tool.toolkit || tool.toolkit === integration.composio.toolkit))
      .map(toOfferedTool);
    if (offered.length === 0) return [];
    const id = composioConnectionId(integration);
    return [
      {
        connectionId: id,
        slug: id,
        displayName: integration.name,
        urlHost: COMPOSIO_URL_HOST,
        allowWriteTools,
        requireApprovalForAll,
        tools: offered,
      },
    ];
  });
  return { client, sessionId, offers };
}

const integrationFor = (connectionId: string) =>
  COMPOSIO_INTEGRATIONS.find(integration => composioConnectionId(integration) === connectionId);

const errorResult = (body: Record<string, unknown>): CustomMcpToolCallResult => ({
  content: [{ type: 'text', text: JSON.stringify(body) }],
  isError: true,
});

/**
 * Composio tools as custom-connector offers, so they share the per-turn cap, approval cards and
 * result wrapping in b4m-core/services/src/llm/tools/customMcpTools.ts. Each call loads the
 * offer again, so a revoked account, a removed allowlist entry or a policy change applies at once.
 */
export const composioToolHost: CustomMcpToolHost = {
  ownsConnection: isComposioConnectionId,

  async listConnections(userId) {
    return (await loadOffers(userId))?.offers ?? [];
  },

  async callTool({ connectionId, userId, toolName, args, approved }) {
    const integration = integrationFor(connectionId);
    try {
      const loaded = integration ? await loadOffers(userId, integration) : null;
      const offer = loaded?.offers.find(candidate => candidate.connectionId === connectionId);
      const tool = offer?.tools.find(candidate => candidate.name === toolName);
      if (!loaded || !offer || !tool || !isCustomToolOffered(tool, offer)) {
        return { result: errorResult({ outcome: 'not_found' }) };
      }
      if (requiresMcpConnectionToolApproval(tool, offer.requireApprovalForAll) && !approved) {
        return { result: errorResult({ outcome: 'refused', reason: 'approval_required' }) };
      }
      const execution = await loaded.client.executeInSession(loaded.sessionId, toolName, args);
      if (execution.outcome !== 'completed') {
        return { result: errorResult({ outcome: execution.outcome, error: execution.error }) };
      }
      return { result: { content: [{ type: 'text', text: JSON.stringify(execution.data ?? null) }] } };
    } catch (error) {
      Logger.warn('[composio] Tool call failed', {
        connectionId,
        tool: toolName,
        error: error instanceof Error ? error.message : String(error),
      });
      return { result: errorResult({ outcome: 'error', reason: 'composio_unavailable' }) };
    }
  },
};

/** Whether the confirm route may still run this card: the tool is offered now, as a listing would offer it. */
export async function isComposioToolStillOffered(
  userId: string,
  connectionId: string,
  toolName: string
): Promise<boolean> {
  const integration = integrationFor(connectionId);
  if (!integration) return false;
  const loaded = await loadOffers(userId, integration);
  const offer = loaded?.offers.find(candidate => candidate.connectionId === connectionId);
  const tool = offer?.tools.find(candidate => candidate.name === toolName);
  return Boolean(offer && tool && isCustomToolOffered(tool, offer));
}
