/**
 * External MCP commands (b4m mcp list, b4m mcp add, etc.)
 * These run outside the interactive CLI session
 */

import { ConfigStore, McpToggleRefusedError, type McpToggleOverride } from '../storage/ConfigStore.js';
import type { CliConfig } from '../storage/types.js';
import { mcpServerTarget } from '../utils/mcpServerTarget.js';
import packageJson from '../../package.json';

interface McpCommandArgs {
  _: (string | number)[];
  name?: string;
  command?: string;
  args?: string[];
  http?: boolean;
  local?: boolean;
  port?: number;
  apiKey?: string;
  apiUrl?: string;
  [key: string]: unknown;
}

/**
 * Main handler for MCP subcommands
 */
export async function handleMcpCommand(subcommand: string, argv: McpCommandArgs): Promise<void> {
  const configStore = new ConfigStore();
  const config = await configStore.load();

  switch (subcommand) {
    case 'list':
      await handleList(config);
      break;

    case 'add': {
      if (!argv.name) {
        console.error('❌ Usage: b4m mcp add <name> -- <command> [args...]');
        console.error('');
        console.error('The -- separator is required to separate the server name from the command.');
        console.error('');
        console.error('Examples:');
        console.error('  b4m mcp add context7 -- npx -y @upstash/context7-mcp');
        console.error('  b4m mcp add github -- docker run -i ghcr.io/modelcontextprotocol/servers/github');
        process.exit(1);
      }

      // Parse the -- separator manually: yargs doesn't handle variadic args after --.
      // Everything after -- is the MCP server command and its args.
      const dashDashIndex = process.argv.indexOf('--');

      if (dashDashIndex === -1) {
        console.error('❌ Missing -- separator');
        console.error('');
        console.error('Usage: b4m mcp add <name> -- <command> [args...]');
        console.error('');
        console.error('The -- separator is required to separate the server name from the command.');
        process.exit(1);
      }

      const commandParts = process.argv.slice(dashDashIndex + 1);

      if (commandParts.length === 0) {
        console.error('❌ No command specified after --');
        console.error('');
        console.error('Usage: b4m mcp add <name> -- <command> [args...]');
        process.exit(1);
      }

      const command = commandParts[0];
      const args = commandParts.slice(1);

      await handleAdd(config, argv.name, command, args, configStore);
      break;
    }

    case 'remove':
      if (!argv.name) {
        console.error('❌ Usage: b4m mcp remove <name>');
        process.exit(1);
      }
      await handleRemove(argv.name, configStore);
      break;

    case 'enable':
      if (!argv.name) {
        console.error('❌ Usage: b4m mcp enable <name>');
        process.exit(1);
      }
      await handleEnable(argv.name, configStore);
      break;

    case 'disable':
      if (!argv.name) {
        console.error('❌ Usage: b4m mcp disable <name>');
        process.exit(1);
      }
      await handleDisable(argv.name, configStore);
      break;

    case 'serve': {
      // Lazily loaded: only `serve` pulls in the MCP server SDK + node:http, so
      // the lightweight config subcommands (list/add/...) stay cheap to import.
      const { handleMcpServeCommand } = await import('../mcp/serve.js');
      await handleMcpServeCommand({
        http: Boolean(argv.http),
        local: Boolean(argv.local),
        port: typeof argv.port === 'number' ? argv.port : undefined,
        apiKey: typeof argv.apiKey === 'string' ? argv.apiKey : undefined,
        apiUrl: typeof argv.apiUrl === 'string' ? argv.apiUrl : undefined,
        token: typeof argv.token === 'string' ? argv.token : undefined,
        toolsets: typeof argv.toolsets === 'string' ? argv.toolsets : undefined,
        version: packageJson.version,
      });
      break;
    }

    default:
      console.error(`❌ Unknown MCP subcommand: ${subcommand}`);
      console.error('');
      console.error('Available commands:');
      console.error('  b4m mcp list                      - List configured MCP servers');
      console.error('  b4m mcp add <name> -- <command>   - Add a new MCP server');
      console.error('  b4m mcp remove <name>             - Remove an MCP server');
      console.error('  b4m mcp enable <name>             - Enable an MCP server');
      console.error('  b4m mcp disable <name>            - Disable an MCP server');
      console.error('  b4m mcp serve [--http|--local]    - Run Bike4Mind as an MCP server');
      process.exit(1);
  }
}

/**
 * List configured MCP servers
 */
async function handleList(config: CliConfig): Promise<void> {
  if (config.mcpServers.length === 0) {
    console.log('📡 No MCP servers configured.');
    console.log('');
    console.log('To add an MCP server:');
    console.log('  b4m mcp add <name> -- <command> [args...]');
    console.log('');
    console.log('Examples:');
    console.log('  b4m mcp add context7 -- npx -y @upstash/context7-mcp');
    console.log('  b4m mcp add github -- docker run -i ghcr.io/modelcontextprotocol/servers/github');
    return;
  }

  console.log('📡 Configured MCP Servers:\n');

  for (const server of config.mcpServers) {
    const status = server.enabled ? '✅ Enabled' : '⏸️  Disabled';
    const target = mcpServerTarget(server);

    console.log(`• ${server.name} - ${status}`);
    console.log(`  ${target.label}: ${target.value}`);

    if (Object.keys(server.env).length > 0) {
      const envKeys = Object.keys(server.env).join(', ');
      console.log(`  Env vars: ${envKeys}`);
    }
    console.log('');
  }

  console.log('To manage servers:');
  console.log('  b4m mcp add <name> -- <command> [args...]  - Add server');
  console.log('  b4m mcp remove <name>                      - Remove server');
  console.log('  b4m mcp enable <name>                      - Enable server');
  console.log('  b4m mcp disable <name>                     - Disable server');
}

/**
 * Add a new MCP server
 */
async function handleAdd(
  config: CliConfig,
  name: string,
  command: string,
  args: string[],
  configStore: ConfigStore
): Promise<void> {
  // Check if server already exists
  const existing = config.mcpServers.find(s => s.name === name);
  if (existing) {
    console.error(`❌ MCP server "${name}" already exists.`);
    console.error('   Use "b4m mcp remove" first to replace it.');
    process.exit(1);
  }

  // Validate name (alphanumeric, dash, underscore only)
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    console.error('❌ Server name must contain only alphanumeric characters, dashes, and underscores.');
    process.exit(1);
  }

  // Add new server
  const newServer = {
    name,
    command,
    args,
    env: {},
    enabled: true,
  };

  try {
    // Global-layer mutator: never persists repo-sourced (merged) config.
    await configStore.addMcpServer(newServer);
    console.log(`✅ Added MCP server "${name}"`);
    console.log('');
    console.log('Configuration saved to: ~/.bike4mind/config.json');
    console.log('');
    console.log('The server will be available next time you start the CLI.');
  } catch (error) {
    console.error(`❌ Failed to save configuration:`, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

/**
 * Remove an MCP server
 */
async function handleRemove(name: string, configStore: ConfigStore): Promise<void> {
  try {
    if (!(await configStore.findMcpServer(name))) {
      console.error(`\u274C MCP server "${name}" not found.`);
      process.exit(1);
    }

    await configStore.removeMcpServer(name);
    console.log(`✅ Removed MCP server "${name}"`);
    console.log('');
    console.log('Configuration saved to: ~/.bike4mind/config.json');

    // The saved entry may have been hiding, or hidden by, another source's server of the same name.
    const remaining = await configStore.findMcpServer(name).catch((error: unknown) => error);
    if (remaining instanceof McpToggleRefusedError) {
      console.log('');
      console.log(`Another definition remains: ${remaining.message}`);
    }
  } catch (error) {
    exitOnToggleRefusal(error);
    console.error(`❌ Failed to save configuration:`, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const OVERRIDE_NOTES: Record<NonNullable<McpToggleOverride>, string> = {
  'strict-mcp-config':
    'Saved in your config, but --strict-mcp-config ignores your config and connects only the servers in --mcp-config while it is passed.',
  'mcp-config':
    'Saved in your config, but --mcp-config also defines this server and its definition still applies while that file is passed.',
};

/** A refusal from the server's source, where nothing was written, is printed as it is and exits. */
function exitOnToggleRefusal(error: unknown): void {
  if (!(error instanceof McpToggleRefusedError)) return;
  console.error(`\u274C ${error.message}`);
  process.exit(1);
}

/**
 * Enable an MCP server
 */
async function handleEnable(name: string, configStore: ConfigStore): Promise<void> {
  try {
    const server = await configStore.findMcpServer(name);

    if (!server) {
      console.error(`❌ MCP server "${name}" not found.`);
      process.exit(1);
    }

    if (server.enabled === true) {
      console.log(`ℹ️  MCP server "${name}" is already enabled.`);
      if (server.overriddenBy) console.log(OVERRIDE_NOTES[server.overriddenBy]);
      return;
    }

    const { overriddenBy } = await configStore.toggleMcpServer(name, true);
    console.log(`✅ Enabled MCP server "${name}"`);
    console.log('');
    console.log(overriddenBy ? OVERRIDE_NOTES[overriddenBy] : 'The server will connect next time you start the CLI.');
  } catch (error) {
    exitOnToggleRefusal(error);
    console.error(`❌ Failed to save configuration:`, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

/**
 * Disable an MCP server
 */
async function handleDisable(name: string, configStore: ConfigStore): Promise<void> {
  try {
    const server = await configStore.findMcpServer(name);

    if (!server) {
      console.error(`❌ MCP server "${name}" not found.`);
      process.exit(1);
    }

    if (server.enabled === false) {
      console.log(`ℹ️  MCP server "${name}" is already disabled.`);
      if (server.overriddenBy) console.log(OVERRIDE_NOTES[server.overriddenBy]);
      return;
    }

    const { overriddenBy } = await configStore.toggleMcpServer(name, false);
    console.log(`✅ Disabled MCP server "${name}"`);
    console.log('');
    console.log(
      overriddenBy ? OVERRIDE_NOTES[overriddenBy] : 'The server will not connect next time you start the CLI.'
    );
  } catch (error) {
    exitOnToggleRefusal(error);
    console.error(`❌ Failed to save configuration:`, error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
