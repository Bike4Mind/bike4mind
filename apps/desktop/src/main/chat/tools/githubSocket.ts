import { chmod, rm } from 'node:fs/promises';
import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import {
  classifyGitHubRequest,
  GITHUB_API_HOST,
  type GitHubDecisionReason,
  type GitHubGrant,
  type GitHubScope,
} from './githubGrant';

/**
 * The unix socket one sandboxed call's gh talks to instead of the network (docs/sandbox-network-design.md 4.11).
 * gh sends plain HTTP here (its `http_unix_socket` setting); the app judges each request with `classifyGitHubRequest`,
 * attaches the login only when that says so, and sends what it read to api.github.com over TLS. The socket belongs to
 * one call, and its sandbox profile allows that socket alone, so which call a request is from is never taken from the
 * request itself.
 */

/** One request a call sent through its socket, as the approval log counts it. */
export type GitHubRequestRecord = {
  /** The host the request named: api.github.com, or one the socket refused. */
  host: string;
  method: string;
  reason: GitHubDecisionReason | 'too-large' | 'refused-host';
  attached: boolean;
  /** The status the call got: GitHub's, or the socket's own for a request it did not send. */
  status: number;
};

export type GitHubSocketOptions = {
  /** Where to listen; the folder must exist and be the app's own. */
  path: string;
  grant: GitHubGrant;
  scope: GitHubScope;
  /** The login for a request that gets it; null sends the request without one. Never throws. */
  login: () => Promise<string | null>;
  /** Whether the call's allowlist lets it reach api.github.com; when not, nothing is sent. */
  apiAllowed: boolean;
  onRequest: (record: GitHubRequestRecord) => void;
  /** Sends one request upstream; tests swap in a local server. */
  send?: (options: https.RequestOptions) => http.ClientRequest;
};

export type GitHubSocket = { close: () => Promise<void> };

/** A body larger than this is not read, and the request is not sent (bytes). gh's API bodies are far smaller. */
const MAX_BODY_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;

/** Request headers never passed on: credentials, method overrides, and the ones that describe this hop. */
const DROPPED_REQUEST_HEADER =
  /^(authorization|cookie|host|content-length|transfer-encoding|connection|keep-alive|te|trailer|upgrade|expect|forwarded|proxy-.*|x-forwarded-.*|x-http-method.*|x-method-override)$/i;
const DROPPED_RESPONSE_HEADER = /^(connection|keep-alive|transfer-encoding|trailer|upgrade|proxy-.*)$/i;

export async function openGitHubSocket(options: GitHubSocketOptions): Promise<GitHubSocket> {
  const send = options.send ?? https.request;
  const server = http.createServer((request, response) => {
    void handle(request, response, options, send).catch(() => {
      if (!response.headersSent) respond(response, 502, 'The request could not be sent.');
      else response.destroy();
    });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = UPSTREAM_TIMEOUT_MS;
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  await chmod(options.path, 0o600);
  return {
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(options.path, { force: true });
    },
  };
}

async function handle(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  options: GitHubSocketOptions,
  send: NonNullable<GitHubSocketOptions['send']>
): Promise<void> {
  const method = request.method ?? 'GET';
  const host = (request.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  const record = (reason: GitHubRequestRecord['reason'], attached: boolean, status: number): void =>
    options.onRequest({ host: /^[a-z0-9.-]{1,253}$/.test(host) ? host : 'invalid', method, reason, attached, status });
  const body = await readBody(request);
  if (body === null) {
    record('too-large', false, 413);
    return respond(response, 413, 'The request body is too large to send from inside the sandbox.');
  }
  const decision = classifyGitHubRequest(
    { host, method, target: request.url ?? '', ...(body.length > 0 ? { body: body.toString('utf8') } : {}) },
    options.grant,
    options.scope
  );
  if (decision.reason === 'other-host') {
    record('other-host', false, 502);
    return respond(response, 502, `Only ${GITHUB_API_HOST} is reachable through this socket.`);
  }
  if (!options.apiAllowed) {
    record('refused-host', false, 403);
    return respond(response, 403, `${GITHUB_API_HOST} is not in the sandbox network allowlist.`);
  }
  const login = decision.attach ? await options.login() : null;
  const attached = login !== null;
  const outgoing = decision.body !== undefined ? Buffer.from(decision.body, 'utf8') : body;
  const headers = forwardedHeaders(request.headers, outgoing.length);
  if (login !== null) headers.authorization = `token ${login}`;
  await new Promise<void>((resolve, reject) => {
    const upstream = send({
      host: GITHUB_API_HOST,
      port: 443,
      servername: GITHUB_API_HOST,
      method,
      path: decision.target ?? request.url ?? '/',
      headers,
      timeout: UPSTREAM_TIMEOUT_MS,
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timed out')));
    upstream.on('error', error => {
      if (response.headersSent) {
        response.destroy();
        resolve();
      } else {
        record(decision.reason, attached, 502);
        reject(error);
      }
    });
    upstream.on('response', incoming => {
      const status = incoming.statusCode ?? 502;
      response.writeHead(status, incoming.statusMessage, returnedHeaders(incoming.headers));
      incoming.pipe(response);
      incoming.on('end', () => {
        record(decision.reason, attached, status);
        resolve();
      });
      incoming.on('error', () => {
        record(decision.reason, attached, status);
        response.destroy();
        resolve();
      });
    });
    upstream.end(outgoing);
  });
}

/** The whole body, or null when it is over the cap. */
async function readBody(request: http.IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function forwardedHeaders(incoming: IncomingHttpHeaders, length: number): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && !DROPPED_REQUEST_HEADER.test(name)) headers[name] = value;
  }
  headers.host = GITHUB_API_HOST;
  headers['content-length'] = String(length);
  return headers;
}

function returnedHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && !DROPPED_RESPONSE_HEADER.test(name)) headers[name] = value;
  }
  return headers;
}

function respond(response: http.ServerResponse, status: number, message: string): void {
  const body = `${JSON.stringify({ message: `B4M Desktop sandbox: ${message}` })}\n`;
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}
