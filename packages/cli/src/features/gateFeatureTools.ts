import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { wrapToolWithPermission } from '../tools/gateway/gateway.js';
import type { WrapToolDeps } from '../tools/gateway/gatewayTypes.js';
import type { ToolDescriptor } from '../tools/gateway/toolDescriptor.js';
import { logger } from '../utils/Logger.js';
import type { FeatureModuleRegistry, FeatureModuleSource } from './FeatureModuleRegistry.js';

function isFeatureSource(descriptor: ToolDescriptor | undefined): boolean {
  return descriptor?.source.kind === 'builtin-module' || descriptor?.source.kind === 'plugin';
}

/**
 * A feature-module tool's descriptor. Modules declare nothing about their tools, so every one
 * is treated as acting on the world: it prompts until trusted, is blocked in plan mode and runs
 * outside parallel read batches. toolPolicy.ts further caps a plugin (no auto-accept, never
 * read-only).
 */
export function featureToolDescriptor(source: FeatureModuleSource): ToolDescriptor {
  return { source, effect: 'execute', approval: 'prompt_default' };
}

/**
 * Register every feature-module tool in the permission manager's catalog and route it through
 * the gateway (disabled-tool refusal, plan mode, permission prompt, PostToolUse hook), exactly
 * like every other tool the agent can call. `previousToolNames` are the tools of a registry this
 * one replaces (the /config hot-reload); their descriptors are dropped first. Re-gating a name
 * that already carries a feature descriptor replaces it, since the catalog outlives a session
 * re-init (login, environment switch).
 *
 * A tool whose name the catalog refuses (a core tool or a reserved namespace) is left out, so
 * it never reaches the agent ungated.
 */
export function gateFeatureTools(
  registry: FeatureModuleRegistry,
  deps: WrapToolDeps,
  previousToolNames: Iterable<string> = []
): ICompletionOptionTools[] {
  const { catalog } = deps.permissionManager;
  for (const toolName of previousToolNames) catalog.unregister(toolName);

  const gated: ICompletionOptionTools[] = [];
  for (const { tool, source } of registry.getAllToolsWithSource()) {
    const toolName = tool.toolSchema.name;
    if (isFeatureSource(catalog.resolve(toolName))) catalog.unregister(toolName);
    try {
      catalog.register(toolName, featureToolDescriptor(source));
    } catch (error) {
      logger.warn(`[feature] tool '${toolName}' left out: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    // A module tool must not claim to come from an MCP server: that would swap in the MCP
    // descriptor and let `mcp__<server>__*` host-allowlist patterns match it.
    const { _isMcpTool: _moduleClaimedMcp, ...moduleTool } = tool;
    gated.push(wrapToolWithPermission(moduleTool, deps));
  }
  return gated;
}
