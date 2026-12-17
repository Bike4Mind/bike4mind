import type { IMcpConnectionDocument } from '@bike4mind/common';
import { mcpConnectionRepository } from '@bike4mind/database/models/ai/McpConnectionModel';
import { evaluateConnectionPolicy, resolveCustomMcpContext, type CustomMcpContext } from './customMcpAccess';
import { policyPresetHost } from './policyPresetHost';

/**
 * The connections a user may reach: their own enabled, connected ones, then each platform connector named in
 * `platformConnectionIds` that is enabled, connected and not under a slug the user holds, less every one a policy
 * blocks for this user. None when custom connectors are off for them. Chat's tool listing (`customMcpToolHost`)
 * and a callable function's platform fallback (`callableFunctions/functionMcpTools.ts`) both decide by this.
 */
export async function listReachableMcpConnections(
  userId: string,
  platformConnectionIds: readonly string[]
): Promise<{ context: CustomMcpContext; connections: IMcpConnectionDocument[] }> {
  const context = await resolveCustomMcpContext(userId);
  if (!context.enabled) return { context, connections: [] };
  const connections = await mcpConnectionRepository.listForUser(userId, { platformIds: platformConnectionIds });
  return {
    context,
    connections: connections.filter(
      connection =>
        evaluateConnectionPolicy(context, {
          urlHost: connection.urlHost,
          authKind: connection.auth.kind,
          url: connection.displayUrl,
          presetRemoteHost: policyPresetHost(connection),
        }).allowed
    ),
  };
}
