import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ALL_TOOLS,
  ALWAYS_ON_TOOLSETS,
  DEFAULT_TOOLSETS,
  WAIT_BUDGET_SECONDS,
  createFetchBlobs,
  createStdioTransport,
  parseToolsets,
  readCaller,
  readOnlyToolsets,
  registerBike4MindPrompts,
  registerBike4MindResources,
  registerBike4MindTools,
  type Caller,
  type ToolContext,
  type ToolsetId,
} from '@bike4mind/mcp-server';
import { B4mApiClient } from './b4mApiClient.js';
import { registerTools, restrictToolsToKeyScopes, TOOL_NAMES } from './tools.js';
import { discoverManifestTools, registerManifestEntries } from './manifestTools.js';
import { registerSolverTools } from './solverTools.js';
import { localModelToolsDeps, registerModelTools, type ModelToolsDeps } from './modelTools.js';
import { registerResources } from './resources.js';
import { briefcasePrompts } from './prompts.js';
import type { ConfigStore } from '../storage/ConfigStore.js';

export interface BuildServerOptions {
  baseURL: string;
  apiKey?: string;
  configStore?: ConfigStore;
  version: string;
  /** Raw `--toolsets` value; parsed with the package's parseToolsets (unset: the default set). */
  toolsets?: string;
}

/**
 * What one `mcp serve` run exposes, resolved once at startup. `readOnly` is a stored-login admin session (or one
 * whose admin flag could not be read): only the package's read-only toolsets are offered, and none of the CLI's
 * own backend tools, which carry no read-only annotation yet.
 */
export interface Surface {
  ctx: ToolContext;
  readOnly: boolean;
  /**
   * The CLI's own tools (backend, solver, manifest and local model tools), which belong to no package toolset yet.
   * Served only when `--toolsets` covers the default set, so naming specific toolsets narrows the whole list.
   */
  cliTools: boolean;
  /** Toolsets asked for but withheld by the read-only guard. */
  withheld: ToolsetId[];
}

const CALLER_TIMEOUT_MS = 5 * 1000;
const CLI_TOOL_NAMES = new Set(TOOL_NAMES);

/** The caller, or undefined after `timeoutMs` (ms) or on any failure. */
export async function readCallerWithin(
  ctxTransport: ToolContext['transport'],
  timeoutMs = CALLER_TIMEOUT_MS
): Promise<Caller | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The abort alone is not a hard limit: the axios 401-refresh interceptor and its lock wait ignore the signal.
  const stalled = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, timeoutMs);
  });
  try {
    return await Promise.race([readCaller(ctxTransport, controller.signal).catch(() => undefined), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the package ToolContext for this run: one GET /api/v1/me gives the key's scopes and, for a stored login,
 * the admin flag. Throws UnknownToolsetError on a bad `--toolsets` before any network call.
 */
export async function resolveSurface(options: BuildServerOptions, client: B4mApiClient): Promise<Surface> {
  const requested = parseToolsets(options.toolsets);
  const transport = createStdioTransport({ baseUrl: options.baseURL, fetch: client.authorizedFetch });
  const caller = await readCallerWithin(transport);
  // Fail closed: a stored login is read-only unless the server says plainly it is not an admin.
  const readOnly = !options.apiKey && caller?.isAdmin !== false;
  const allowed = new Set<ToolsetId>([...readOnlyToolsets(), ...ALWAYS_ON_TOOLSETS]);
  const toolsets = readOnly ? new Set([...requested].filter(id => allowed.has(id))) : requested;
  return {
    readOnly,
    cliTools: DEFAULT_TOOLSETS.every(id => requested.has(id)),
    withheld: [...requested].filter(id => !toolsets.has(id)),
    ctx: {
      transport,
      // Signed storage URLs carry no credentials, and stdio cannot know the storage origins.
      blobs: createFetchBlobs({ baseUrl: options.baseURL, allowedOrigins: 'any-https' }),
      kind: 'stdio',
      scopes: caller?.scopes ?? 'all',
      toolsets,
      waitBudgetSeconds: WAIT_BUDGET_SECONDS.stdio,
      baseUrl: options.baseURL,
    },
  };
}

/** The stderr line a read-only session prints at startup. */
export function readOnlyNotice(surface: Surface): string {
  const withheld = surface.withheld.length ? ` (withheld: ${surface.withheld.join(', ')})` : '';
  return (
    `Signed in as an administrator (or the role could not be read): serving read-only tools only, plus stop_job ` +
    `for your own jobs${withheld}. ` +
    'Pass --api-key or set B4M_API_KEY to use a scoped key instead.\n'
  );
}

/**
 * Build a Bike4Mind MCP server on a resolved {@link Surface}: the package's tools, resources and prompts (with the
 * Briefcase prompts listed first), plus the CLI's own tools and file/project/artifact resources and the
 * credential-free `b4m://agent-quest` manifest. Sync, so `--http` can build one per request.
 */
export function buildMcpServer(
  options: BuildServerOptions,
  surface: Surface,
  client = new B4mApiClient(options.baseURL, options.configStore, options.apiKey)
): McpServer {
  const server = new McpServer(
    { name: 'bike4mind', version: options.version },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );

  const includeCliTools = !surface.readOnly && surface.cliTools;
  // Keep legacy argument shapes when the legacy CLI and shared opt-in toolsets are both enabled.
  const packageTools = includeCliTools
    ? ALL_TOOLS.filter(tool => DEFAULT_TOOLSETS.includes(tool.toolset) || !CLI_TOOL_NAMES.has(tool.name))
    : ALL_TOOLS;
  registerBike4MindTools(server, surface.ctx, packageTools);
  if (includeCliTools) registerTools(server, client);
  registerBike4MindResources(server, surface.ctx);
  registerResources(server, client);
  registerBike4MindPrompts(server, surface.ctx, { upstream: briefcasePrompts(client) });
  restrictToolsToKeyScopes(server, surface.ctx.scopes);

  return server;
}

/**
 * {@link buildMcpServer} plus the tools only an authenticated, entitled caller gets, which the server
 * reports at startup, and the local model tools. Stdio only: the HTTP transport trusts anything that
 * can reach its socket, so it uses the plain builder and never offers these.
 */
export async function buildStdioMcpServer(
  options: BuildServerOptions,
  modelTools: ModelToolsDeps = localModelToolsDeps(options.configStore),
  notice: (line: string) => void = line => process.stderr.write(line)
): Promise<McpServer> {
  const client = new B4mApiClient(options.baseURL, options.configStore, options.apiKey);
  const surface = await resolveSurface(options, client);
  if (surface.readOnly) notice(readOnlyNotice(surface));
  const server = buildMcpServer(options, surface, client);
  if (!surface.cliTools) return server;
  if (surface.readOnly) {
    registerModelTools(server, modelTools);
    return server;
  }
  const [, manifestEntries] = await Promise.all([registerSolverTools(server, client), discoverManifestTools(client)]);
  registerModelTools(server, modelTools);
  // Last: a manifest entry named like any tool above is skipped.
  registerManifestEntries(server, client, manifestEntries);
  return server;
}

/**
 * `mcp serve --local`: only the local model tools, which need the model runtime and Hugging Face but
 * never a Bike4Mind backend, so it builds no API client. Stdio only, like {@link buildStdioMcpServer}.
 */
export function buildLocalMcpServer(
  options: Pick<BuildServerOptions, 'configStore' | 'version'>,
  modelTools: ModelToolsDeps = localModelToolsDeps(options.configStore)
): McpServer {
  const server = new McpServer({ name: 'bike4mind', version: options.version }, { capabilities: { tools: {} } });
  registerModelTools(server, modelTools);
  return server;
}
