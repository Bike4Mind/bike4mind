import type { UntrustToolResult } from '../storage/ConfigStore';
import type { PermissionManager } from './PermissionManager';

interface UntrustToolSession {
  /** Whether the running session trusted the tool before `/untrust` removed it. */
  wasTrusted: boolean;
  /** The session's permission state after the removal. */
  permissionManager: Pick<PermissionManager, 'isSessionTrusted' | 'needsPermission'>;
}

/** The `/untrust <tool>` reply, naming each trusted-tools list the tool was removed from. */
export function untrustToolMessage(toolName: string, result: UntrustToolResult, session: UntrustToolSession): string {
  const lists = [
    result.global ? 'global (~/.bike4mind/config.json)' : null,
    result.projectLocal ? 'project-local (.bike4mind/local.json)' : null,
  ].filter((list): list is string => list !== null);

  const sessionAnswer = session.permissionManager.isSessionTrusted(toolName)
    ? " Your 'Allow for this session' answer still applies until the session ends."
    : '';
  const next =
    sessionAnswer || (session.permissionManager.needsPermission(toolName) ? ' It will ask for permission again.' : '');

  if (lists.length > 0) {
    return `✅ Tool '${toolName}' removed from the ${lists.join(' and ')} trusted list${lists.length > 1 ? 's' : ''}.${next}`;
  }
  // A team-wide /trust, or a trust that could not be saved, lives only in the session.
  if (session.wasTrusted) {
    return `✅ Tool '${toolName}' is no longer trusted in this session; it was not in the global or project-local list.${next}`;
  }
  return `Tool '${toolName}' was not trusted in the global or project-local list; nothing to remove.${sessionAnswer}`;
}
