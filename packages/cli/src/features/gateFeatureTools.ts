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
 * like every other tool the agent can call. `previousToolNames` are the tools a previous call
 * installed (its return value) for the registry this one replaces (the /config hot-reload);
 * their feature descriptors are dropped first, and any other descriptor under the name stays. Re-gating a name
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
  for (const toolName of previousToolNames) {
    if (isFeatureSource(catalog.resolve(toolName))) catalog.unregister(toolName);
  }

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

/**
 * The /config hot-reload swap: gate `registry`'s tools, then replace in `liveTools` (mutated in
 * place, since tool_search holds the array) only the tools in `installedToolNames`, the set the
 * gateway installed last time. A tool that already owned a name a module declared was never
 * replaced, so it stays in the list with its descriptor. Returns the new installed set.
 */
export function reloadFeatureTools(
  registry: FeatureModuleRegistry,
  deps: WrapToolDeps,
  liveTools: ICompletionOptionTools[],
  installedToolNames: ReadonlySet<string>
): ReadonlySet<string> {
  const gated = gateFeatureTools(registry, deps, installedToolNames);
  const baseTools = liveTools.filter(tool => !installedToolNames.has(tool.toolSchema.name));
  liveTools.splice(0, liveTools.length, ...baseTools, ...gated);
  return new Set(gated.map(tool => tool.toolSchema.name));
}
