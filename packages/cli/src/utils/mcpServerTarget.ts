import type { CliConfig } from '../storage/types.js';
import { sanitizeTerminalText } from './sanitizeTerminalText.js';

/**
 * What an MCP server connects to, for display: its URL or its command line.
 * Sanitized because a disabled project server is listed without the user approving it.
 */
export function mcpServerTarget(server: CliConfig['mcpServers'][number]): { label: 'URL' | 'Command'; value: string } {
  if (server.url !== undefined) return { label: 'URL', value: sanitizeTerminalText(server.url) };
  return { label: 'Command', value: sanitizeTerminalText([server.command, ...(server.args ?? [])].join(' ')) };
}
