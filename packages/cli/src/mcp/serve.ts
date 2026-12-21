/**
 * `b4m mcp serve` - expose Bike4Mind as an MCP server.
 *
 * Two transports: stdio (default, for Claude Desktop and other local clients)
 * and stateless streamable HTTP (`--http`). Auth precedence is
 * `--api-key` > `B4M_API_KEY` > the stored OAuth JWT; the endpoint is
 * `B4M_API_URL` > `--api-url` > the CLI's configured backend. `--local` (stdio
 * only) serves just the local model tools and needs no endpoint at all.
 * `--toolsets` picks the package toolsets (default: the default set); an unknown
 * id fails before any frame is written. The CLI's own tools come only with a
 * selection that covers the default set.
 *
 * Transport contract for stdio: stdout carries the JSON-RPC frame stream and
 * NOTHING else, so all diagnostics are forced to stderr before ANY other work
 * runs (mirrors the acp command's captureStdout - see src/commands/acpCommand.ts).
 *
 * HTTP mode binds loopback only (127.0.0.1) and requires `Authorization: Bearer
 * <token>` on every request. Token precedence is `--token` > `B4M_MCP_TOKEN` >
 * one generated at startup. DNS-rebinding protection (Host/Origin checks) stays on.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { WebStandardStreamableHTTPServerTransport, type McpServer } from '@modelcontextprotocol/server';
import { ConfigStore } from '../storage/ConfigStore.js';
import { parseApiUrl, requireApiUrl } from '../utils/apiUrl.js';
import { MODEL_TOOL_NAMES } from './modelTools.js';
import { parseToolsets } from '@bike4mind/mcp-server';
import { B4mApiClient } from './b4mApiClient.js';
import {
  buildLocalMcpServer,
  buildMcpServer,
  buildStdioMcpServer,
  readOnlyNotice,
  resolveSurface,
  type BuildServerOptions,
  type Surface,
} from './server.js';
import { logger } from '../utils/Logger.js';

const HTTP_PATH = '/mcp';

export interface ServeOptions {
  http?: boolean;
  /** Serve only the local model tools, without a Bike4Mind backend. Stdio only. */
  local?: boolean;
  port?: number;
  apiKey?: string;
  apiUrl?: string;
  token?: string;
  /** Comma-separated toolset ids, `all` or `default`. */
  toolsets?: string;
  /** CLI version, reported to the client as the server's `version`. */
  version: string;
}

/** Writes a chunk to the real stdout; returns false when backpressured. */
type FrameWriter = (chunk: Uint8Array) => boolean;

/**
 * Capture the real stdout for the JSON-RPC frame stream, then redirect
 * everything else - `console.*` and any stray `process.stdout.write` deep in the
 * stack - to stderr. A single unrelated byte on stdout corrupts a frame, so the
 * whole channel is closed rather than trusting no dependency ever prints.
 */
function captureStdout(): FrameWriter {
  const writeToRealStdout = process.stdout.write.bind(process.stdout) as FrameWriter;

  const toStderr = (...args: unknown[]) => {
    process.stderr.write(args.map(String).join(' ') + '\n');
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;

  // Forward every arg (chunk, encoding, callback) to stderr so a caller's encoding
  // and write-completion callback are honoured and real backpressure is returned;
  // only the destination changes, keeping stdout clean for JSON-RPC frames.
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

  return writeToRealStdout;
}

function resolveBaseURL(options: ServeOptions, configStore: ConfigStore): Promise<string> {
  const explicit = process.env.B4M_API_URL ?? options.apiUrl;
  if (explicit) {
    const parsed = parseApiUrl(explicit);
    if ('error' in parsed) {
      throw new Error(`Invalid API URL: ${parsed.error}`);
    }
    return Promise.resolve(parsed.url);
  }
  return configStore.getApiConfig().then(apiConfig => requireApiUrl(apiConfig));
}

async function resolveBuildOptions(options: ServeOptions, configStore: ConfigStore): Promise<BuildServerOptions> {
  const baseURL = await resolveBaseURL(options, configStore);
  const apiKey = options.apiKey ?? process.env.B4M_API_KEY;
  return { baseURL, apiKey, configStore, version: options.version, toolsets: options.toolsets };
}

/**
 * The server stdio mode runs: the local model tools alone under `--local`, which never resolves an
 * endpoint, otherwise the full set against the resolved backend (failing when none is configured).
 */
export async function buildServeStdioServer(options: ServeOptions, configStore: ConfigStore): Promise<McpServer> {
  if (options.local) {
    process.stderr.write(
      `Serving local model tools only (${MODEL_TOOL_NAMES.join(', ')}); drop --local to serve the Bike4Mind tools.\n`
    );
    return buildLocalMcpServer({ configStore, version: options.version });
  }
  return buildStdioMcpServer(await resolveBuildOptions(options, configStore));
}

async function serveStdio(server: McpServer, writeFrame: FrameWriter): Promise<void> {
  const stdout = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (writeFrame(chunk)) {
        callback();
        return;
      }
      process.stdout.once('drain', () => callback());
    },
  });

  const transport = new StdioServerTransport(process.stdin, stdout);
  await server.connect(transport);

  // Run until the client closes stdin.
  await new Promise<void>(resolve => {
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
}

export interface ResolvedToken {
  token: string;
  source: 'flag' | 'env' | 'generated';
}

export function resolveHttpToken(flag: string | undefined, env: string | undefined): ResolvedToken {
  if (flag) return { token: flag, source: 'flag' };
  if (env) return { token: env, source: 'env' };
  return { token: randomBytes(32).toString('base64url'), source: 'generated' };
}

export function isAuthorized(header: string | undefined, token: string): boolean {
  const match = /^Bearer (.+)$/i.exec(header ?? '');
  if (!match) return false;
  const given = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function maskToken(token: string): string {
  return token.length > 8 ? `${token.slice(0, 4)}...` : '****';
}

async function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  buildOptions: BuildServerOptions,
  surface: Surface,
  port: number
): Promise<void> {
  const request = await toWebRequest(req, port);
  if (!request) {
    res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Request body too large' }, id: null }));
    return;
  }
  // Stateless: a fresh server + transport per request so concurrent clients can
  // never observe each other's in-flight request state. DNS-rebinding protection
  // rejects requests whose Host header is not our loopback origin.
  const server = buildMcpServer(buildOptions, surface);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    enableDnsRebindingProtection: true,
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
    // Reject cross-origin browser posts as well as spoofed Host headers - defense in
    // depth per the MCP streamable-HTTP guidance, since we bind loopback only.
    allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
  });
  try {
    await server.connect(transport);
    const answer = await transport.handleRequest(request);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  } finally {
    void transport.close();
    void server.close();
  }
}

/** The transport's own cap; reading stops here so an oversized body is never held whole. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The Node request as a fetch Request, or undefined when the body exceeds MAX_BODY_BYTES. JSON responses mean the
 * whole body is read up front.
 */
async function toWebRequest(req: IncomingMessage, port: number): Promise<Request | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  return new Request(new URL(req.url ?? '/', `http://127.0.0.1:${port}`), {
    method: req.method,
    headers,
    body: Buffer.concat(chunks),
  });
}

export function createHttpHandler(
  buildOptions: BuildServerOptions,
  surface: Surface,
  port: number,
  token: string
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    // Only the documented endpoint is served; everything else is a 404.
    const pathname = new URL(req.url ?? '/', `http://localhost:${port}`).pathname;
    if (pathname !== HTTP_PATH) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Not found. The MCP endpoint is ${HTTP_PATH}.` }));
      return;
    }

    if (!isAuthorized(req.headers.authorization, token)) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Unauthorized. Send an Authorization: Bearer <token> header.' }));
      return;
    }

    // The server is stateless JSON: a GET would open a standalone SSE stream that never ends, and there is no
    // session to DELETE. 405 tells a client to go on without the stream.
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
      return;
    }

    handleHttpRequest(req, res, buildOptions, surface, port).catch(err => {
      logger.error('MCP HTTP request failed', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null })
        );
      }
    });
  };
}

/** The `--http` surface, resolved once at startup: the caller's scopes and role do not change per request. */
export async function resolveHttpSurface(
  buildOptions: BuildServerOptions,
  notice: (line: string) => void = line => process.stderr.write(line)
): Promise<Surface> {
  const surface = await resolveSurface(
    buildOptions,
    new B4mApiClient(buildOptions.baseURL, buildOptions.configStore, buildOptions.apiKey)
  );
  if (surface.readOnly) notice(readOnlyNotice(surface));
  return surface;
}

async function serveHttp(buildOptions: BuildServerOptions, port: number, resolved: ResolvedToken): Promise<void> {
  const surface = await resolveHttpSurface(buildOptions);
  const httpServer = createServer(createHttpHandler(buildOptions, surface, port, resolved.token));

  // Bind loopback only; there is no flag to change the bind address.
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', () => resolve());
  });

  // stderr, not stdout: keep parity with stdio mode and any log-scraping wrapper.
  process.stderr.write(`Bike4Mind MCP server listening on http://127.0.0.1:${port}${HTTP_PATH}\n`);
  const shown = resolved.source === 'generated' ? resolved.token : maskToken(resolved.token);
  process.stderr.write(`Authorization: Bearer ${shown}\n`);
  process.stderr.write('Set a fixed token with --token or B4M_MCP_TOKEN.\n');

  // Run until a termination signal, then stop accepting connections and let in-flight
  // requests drain so the process exits cleanly instead of being hard-killed.
  await new Promise<void>(resolve => {
    const shutdown = () => httpServer.close(() => resolve());
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

export async function handleMcpServeCommand(options: ServeOptions): Promise<void> {
  if (options.local && options.http) {
    throw new Error('--local serves over stdio only; drop --http.');
  }
  if (options.local && options.toolsets !== undefined) {
    throw new Error('--local serves the local model tools only; drop --toolsets.');
  }
  // Fails on an unknown id before stdout is seized, so the error never lands in the frame stream.
  parseToolsets(options.toolsets);

  // stdio mode: seize stdout for the frame stream BEFORE anything else can print
  // to it (ConfigStore load, endpoint resolution, ...). HTTP mode leaves stdout
  // alone since its frames travel over the socket.
  const writeFrame = options.http ? undefined : captureStdout();

  const configStore = new ConfigStore();

  if (writeFrame) {
    await serveStdio(await buildServeStdioServer(options, configStore), writeFrame);
  } else {
    await serveHttp(
      await resolveBuildOptions(options, configStore),
      options.port ?? 7000,
      resolveHttpToken(options.token, process.env.B4M_MCP_TOKEN)
    );
  }
}
