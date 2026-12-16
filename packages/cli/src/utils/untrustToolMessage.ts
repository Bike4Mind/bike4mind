import type { UntrustToolResult } from '../storage/ConfigStore';

/** The `/untrust <tool>` reply, naming each trusted-tools list the tool was removed from. */
export function untrustToolMessage(toolName: string, result: UntrustToolResult): string {
  const lists = [
    result.global ? 'global (~/.bike4mind/config.json)' : null,
    result.projectLocal ? 'project-local (.bike4mind/local.json)' : null,
  ].filter((list): list is string => list !== null);

  if (lists.length === 0) {
    return `Tool '${toolName}' was not trusted in the global or project-local list; nothing to remove.`;
  }
  return `✅ Tool '${toolName}' removed from the ${lists.join(' and ')} trusted list${lists.length > 1 ? 's' : ''}. It will ask for permission again.`;
}
