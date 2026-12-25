import type { CliConfig } from '../storage/types.js';
import { sanitizeTerminalText } from './sanitizeTerminalText.js';

/**
 * What an MCP server connects to, for display: its URL or its command line.
 * Sanitized because a disabled project server is listed without the user approving it.
 */
export function mcpServerTarget(server: CliConfig['mcpServers'][number]): { label: 'URL' | 'Command'; value: string } {
  // A blank command or url counts as absent, as in mcpServerTransportRefine (ConfigStore.ts).
  if (server.command?.trim()) {
    return { label: 'Command', value: sanitizeTerminalText([server.command, ...(server.args ?? [])].join(' ')) };
  }
  return { label: 'URL', value: sanitizeTerminalText(server.url ?? '') };
}
