import { PermissionDeniedError } from '@bike4mind/common';
import type { PermissionResponse } from '../../../components/PermissionPrompt.js';
import type { PermissionManager } from '../../../utils/PermissionManager.js';
import { isHostAllowlisted } from './hostAllowlist.js';
import type { InteractionMode } from '../../../bootstrap/types.js';
import { commandTextOf, isAutoAcceptable } from '../toolPolicy.js';
import { logger } from '../../../utils/Logger.js';

export type AutoRunInput = {
  toolName: string;
  /** The tool came from an MCP server (`_isMcpTool`); lets `mcp__<server>__*` host patterns match it. */
  isMcpTool: boolean;
  /** A gate (high-risk command, fuzzy edit) demanded an explicit prompt; nothing below may skip it. */
  forcePrompt: boolean;
  isSandboxed: boolean;
  /** The call's command text, when the tool has one. */
  command?: string;
  interactionMode: InteractionMode;
  permissionManager: PermissionManager;
};

/**
 * A tool in `tools.disabled` (global) or `tools.denied` (project) never runs, in any interaction
 * mode. Runs before every other gate. Returns the model-facing refusal, or null when the call may
 * proceed.
 */
export function disabledToolRefusal(toolName: string, permissionManager: PermissionManager): string | null {
  if (!permissionManager.isDenied(toolName)) return null;
  return `Tool "${toolName}" is disabled by the CLI configuration (tools.disabled or the project's tools.denied) and cannot run in any mode. Do not call it again; use another tool or ask the user.`;
}

/**
 * Whether the call runs without a prompt: host-allowlisted, auto-approved / trusted / sandbox
 * auto-allowed, or auto-accept mode (Shift+Tab) for a tool it covers (isAutoAcceptable). A forced
 * prompt overrides all of these, and a disabled or denied tool never qualifies.
 */
export function canRunWithoutPrompt(input: AutoRunInput): boolean {
  const { toolName, isMcpTool, forcePrompt, isSandboxed, command, interactionMode, permissionManager } = input;
  // Evaluated before the forcePrompt check so the allowlist is parsed on the first call, as
  // it always has been.
  const hostAllowlisted = isHostAllowlisted(toolName, { isMcpTool });
  if (forcePrompt || permissionManager.isDenied(toolName)) return false;
  if (hostAllowlisted) return true;
  if (!permissionManager.needsPermission(toolName, { isSandboxed, command })) return true;
  return interactionMode === 'auto-accept' && isAutoAcceptable(permissionManager.catalog.resolve(toolName));
}

/**
 * Apply the user's answer to a permission prompt: deny throws, allow-session trusts the tool (or,
 * for a shell tool, the command's scopes) for the session, allow-always persists the trust.
 * Every non-deny answer lets the call run.
 */
export async function applyPromptResponse(
  toolName: string,
  rawArgs: unknown,
  action: PermissionResponse,
  permissionManager: PermissionManager,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configStore: any // any: ConfigStore has dynamic shape, no shared interface
): Promise<void> {
  if (action === 'deny') {
    throw new PermissionDeniedError(toolName, rawArgs);
  }
  if (action === 'allow-session') {
    if (permissionManager.isCommandScoped(toolName)) {
      const command = commandTextOf(permissionManager.catalog.resolve(toolName), rawArgs);
      if (command !== undefined) permissionManager.trustCommandForSession(toolName, command);
    } else {
      permissionManager.trustToolForSession(toolName);
    }
  }
  if (action === 'allow-always') {
    await persistToolTrust(toolName, permissionManager, configStore);
  }
}

/**
 * What "allow for this session" would remember for this call, for the prompt to show: undefined
 * for a tool trusted whole, null when nothing would be remembered.
 */
export function promptSessionScope(
  toolName: string,
  rawArgs: unknown,
  permissionManager: PermissionManager
): string[] | null | undefined {
  if (!permissionManager.isCommandScoped(toolName)) return undefined;
  const command = commandTextOf(permissionManager.catalog.resolve(toolName), rawArgs);
  return command === undefined ? null : permissionManager.sessionScopeFor(toolName, command);
}

/**
 * Persist an "allow-always" trust decision to project-local or global config.
 *
 * Only writes the repo's project-local layer when the folder is TRUSTED. An
 * untrusted root never re-reads those layers (computeMerged gates on trust), so
 * persisting there would silently lose the decision on the next launch AND drop a
 * .bike4mind/local.json into a repo the user just declined to trust. Untrusted
 * (the default) falls back to the global layer, which is always honored.
 */
export async function persistToolTrust(
  toolName: string,
  permissionManager: PermissionManager,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configStore: any // any: ConfigStore has dynamic shape, no shared interface
): Promise<void> {
  const canTrust = permissionManager.trustTool(toolName);
  if (!canTrust) return;
  const trustKey = permissionManager.trustKey(toolName);

  const projectDir = configStore.getProjectConfigDir();
  if (projectDir && configStore.isProjectTrusted()) {
    try {
      await configStore.initProjectConfig();
      const existingLocal = (await configStore.loadRawProjectLocalConfig()) || {};
      await configStore.saveProjectLocalConfig({
        ...existingLocal,
        trustedTools: [...(existingLocal.trustedTools || []), trustKey],
      });
      return;
    } catch {
      // Fall back to global if local persistence fails.
    }
  }
  try {
    await configStore.trustTool(trustKey);
  } catch (error) {
    // The tool stays trusted for this session; a failed save must not fail the tool call.
    const msg = error instanceof Error ? error.message : String(error);
    logger.warn(`Trusted ${toolName} for this session only; could not save it: ${msg}`);
  }
}
