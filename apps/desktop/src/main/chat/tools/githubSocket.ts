import { chmod, rm } from 'node:fs/promises';
import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import {
  classifyGitHubRequest,
  fieldsShape,
  GITHUB_API_HOST,
  type GitHubDecisionReason,
  type GitHubGrant,
  type GitHubScope,
  pathShape,
} from './githubGrant';

/**
 * The unix socket one sandboxed call's gh talks to instead of the network (docs/sandbox-network-design.md 4.11).
 * gh sends plain HTTP here (its `http_unix_socket` setting); the app judges each request with `classifyGitHubRequest`,
 * attaches the login only when that says so, and sends what it read to api.github.com over TLS. The socket belongs to
 * one call, and its sandbox profile allows that socket alone, so which call a request is from is never taken from the
 * request itself.
 */

/** One request a call sent through its socket, as the approval log records it. Never headers or bodies. */
export type GitHubRequestRecord = {
  /** The host the request named. */
  host: string;
  method: string;
  /** The path with names and numbers left out (githubGrant.ts `pathShape`). */
  shape: string;
  reason: GitHubDecisionReason | 'too-large' | 'refused-host';
  attached: boolean;
  /** The status the call got: the server's, or the socket's own for a request it did not send. */
  status: number;
};

export type GitHubSocketOptions = {
  /** Where to listen; the folder must exist and be the app's own. */
  path: string;
  grant: GitHubGrant;
  scope: GitHubScope;
  /** The login for a request that gets it; null sends the request without one. Never throws. */
  login: () => Promise<string | null>;
  /** Whether the call's allowlist lets it reach api.github.com; when not, nothing is sent there. */
  apiAllowed: boolean;
  onRequest: (record: GitHubRequestRecord) => void;
  /** Sends one request to api.github.com; tests swap in a local server. */
  send?: (options: https.RequestOptions) => http.ClientRequest;
  /**
   * A TLS connection to another host on port 443 through the sandbox proxy as this call, so the proxy's allowlist,
   * address checks and log apply exactly as to the call's other traffic. Absent: other hosts are refused here.
   */
  connectOther?: (host: string) => Promise<Duplex>;
};

export type GitHubSocket = { close: () => Promise<void> };

/** A body larger than this is not read, and the request is not sent (bytes). gh's API bodies are far smaller. */
const MAX_BODY_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;

/** Request headers never passed on: credentials, method overrides, and the ones that describe this hop. */
const DROPPED_REQUEST_HEADER =
  /^(authorization|cookie|host|content-length|transfer-encoding|connection|keep-alive|te|trailer|upgrade|expect|forwarded|proxy-.*|x-forwarded-.*|x-http-method.*|x-method-override)$/i;
const METHOD_OVERRIDE_HEADER = /^(x-http-method.*|x-method-override)$/i;
const DROPPED_RESPONSE_HEADER = /^(connection|keep-alive|transfer-encoding|trailer|upgrade|proxy-.*)$/i;
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export async function openGitHubSocket(options: GitHubSocketOptions): Promise<GitHubSocket> {
  const server = http.createServer((request, response) => {
    void handle(request, response, options).catch(() => {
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
  options: GitHubSocketOptions
): Promise<void> {
  const method = request.method ?? 'GET';
  const named = (request.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  const host = HOST_NAME.test(named) && named.length <= 253 ? named : 'invalid';
  const target = request.url ?? '/';
  const record = (reason: GitHubRequestRecord['reason'], attached: boolean, status: number): void =>
    options.onRequest({ host, method, shape: pathShape(host, target), reason, attached, status });
  const body = await readBody(request);
  if (body === null) {
    record('too-large', false, 413);
    return respond(response, 413, 'The request body is too large to send from inside the sandbox.');
  }
  if (host !== GITHUB_API_HOST) {
    // Never with the login, and only where the proxy would let this call go.
    const connectOther = options.connectOther;
    if (host === 'invalid' || !connectOther) {
      record('refused-host', false, 403);
      return respond(response, 403, `${host} is not reachable from inside the sandbox.`);
    }
    let socket: Duplex;
    try {
      socket = await connectOther(host);
    } catch {
      record('refused-host', false, 403);
      return respond(response, 403, `${host} is not in the sandbox network allowlist.`);
    }
    const sendOther = (sent: https.RequestOptions): http.ClientRequest =>
      http.request({ ...sent, createConnection: () => socket as never });
    return forward(sendOther, host, method, target, body, request.headers, null, response, status =>
      record('other-host', false, status)
    );
  }
  const methodOverride = Object.keys(request.headers).some(name => METHOD_OVERRIDE_HEADER.test(name));
  const decision = classifyGitHubRequest(
    { host, method, target, methodOverride, ...(body.length > 0 ? { body: body.toString('utf8') } : {}) },
    options.grant,
    options.scope
  );
  if (!options.apiAllowed) {
    record('refused-host', false, 403);
    return respond(response, 403, `${GITHUB_API_HOST} is not in the sandbox network allowlist.`);
  }
  const login = decision.attach ? await options.login() : null;
  const outgoing = decision.body !== undefined ? Buffer.from(decision.body, 'utf8') : body;
  // The destination is always the API host: the target is the one the classifier rebuilt, else the client's.
  return forward(
    options.send ?? https.request,
    GITHUB_API_HOST,
    method,
    decision.target ?? target,
    outgoing,
    request.headers,
    login,
    response,
    status =>
      options.onRequest({
        host,
        method,
        // GraphQL by top-level field, so withheld requests can be counted by what they asked for.
        shape: decision.fields ? fieldsShape(decision.fields) : pathShape(host, target),
        reason: decision.reason,
        attached: login !== null,
        status,
      })
  );
}

/** Sends one request and pipes the answer back; the app follows no redirect, which goes back to the client as is. */
function forward(
  send: (options: https.RequestOptions) => http.ClientRequest,
  host: string,
  method: string,
  target: string,
  body: Buffer,
  incoming: IncomingHttpHeaders,
  login: string | null,
  response: http.ServerResponse,
  done: (status: number) => void
): Promise<void> {
  const headers = forwardedHeaders(incoming, host, body.length);
  if (login !== null) headers.authorization = `token ${login}`;
  return new Promise<void>((resolve, reject) => {
    const upstream = send({
      host,
      port: 443,
      servername: host,
      method,
      path: target,
      headers,
      timeout: UPSTREAM_TIMEOUT_MS,
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timed out')));
    upstream.on('error', error => {
      if (response.headersSent) {
        response.destroy();
        resolve();
      } else {
        done(502);
        reject(error);
      }
    });
    upstream.on('response', answer => {
      const status = answer.statusCode ?? 502;
      response.writeHead(status, answer.statusMessage, returnedHeaders(answer.headers));
      answer.pipe(response);
      answer.on('end', () => {
        done(status);
        resolve();
      });
      answer.on('error', () => {
        done(status);
        response.destroy();
        resolve();
      });
    });
    upstream.end(body);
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

function forwardedHeaders(incoming: IncomingHttpHeaders, host: string, length: number): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && !DROPPED_REQUEST_HEADER.test(name)) headers[name] = value;
  }
  headers.host = host;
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

/**
 * A TLS connection to `host` on port 443 through the sandbox proxy at `proxyUrl` (the call's own credential), so the
 * proxy decides, logs and limits it like the call's other connections. Rejects when the proxy refuses it.
 */
export function connectThroughProxy(proxyUrl: string, host: string): Promise<Duplex> {
  const proxy = new URL(proxyUrl);
  const credential = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return new Promise((resolve, reject) => {
    const connect = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: 'CONNECT',
      path: `${host}:443`,
      headers: { host: `${host}:443`, 'proxy-authorization': `Basic ${Buffer.from(credential).toString('base64')}` },
      timeout: UPSTREAM_TIMEOUT_MS,
    });
    connect.once('timeout', () => connect.destroy(new Error('timed out')));
    connect.once('error', reject);
    connect.once('connect', (answer, socket) => {
      if (answer.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the proxy answered ${answer.statusCode}`));
        return;
      }
      const secure = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] });
      secure.once('secureConnect', () => resolve(secure));
      secure.once('error', reject);
    });
    connect.end();
  });
}
