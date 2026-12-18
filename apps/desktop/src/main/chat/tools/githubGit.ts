import { timingSafeEqual } from 'node:crypto';
import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import { classifyGitHubGitRequest, GITHUB_GIT_HOST, gitPathShape, type GitHubScope } from './githubGrant';
import { respond, returnedHeaders, type GitHubRequestRecord } from './githubSocket';

/**
 * The loopback HTTP server one read-grant call's git fetches github.com through (docs/sandbox-network-design.md
 * 4.11). The call's command-scope git config rewrites github.com remotes to `http://127.0.0.1:<port>/<secret>/`; the
 * app judges each request with `classifyGitHubGitRequest`, attaches the login only when that says so, and streams it
 * to github.com over TLS. Any local process can reach a loopback port, so a request without the call's secret is
 * refused and nothing is sent for it.
 */

export type GitHubGitServerOptions = {
  /** The per-call path prefix every request must start with; URL-safe. */
  secret: string;
  scope: GitHubScope;
  /** The login for a request that gets it; null sends the request without one. Never throws. */
  login: () => Promise<string | null>;
  /** Whether the call's allowlist lets it reach github.com; when not, nothing is sent there. */
  allowed: boolean;
  onRequest: (record: GitHubRequestRecord) => void;
  /** Sends one request to github.com; tests swap in a local server. */
  send?: (options: https.RequestOptions) => http.ClientRequest;
};

export type GitHubGitServer = { port: number; close: () => Promise<void> };

/** What an upload-pack request body (the wants and haves) is capped at (bytes); nothing past it is sent. */
const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
/** A connection idle this long is cut (ms); a large pack may take far longer in total. */
const IDLE_TIMEOUT_MS = 60_000;

/** The request headers passed on to github.com; every other one, credentials included, is dropped. */
const FORWARDED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'content-type',
  'content-encoding',
  'content-length',
  'git-protocol',
  'user-agent',
]);

export async function openGitHubGitServer(options: GitHubGitServerOptions): Promise<GitHubGitServer> {
  let closed = false;
  // Requests still sent to github.com, cut when the call ends.
  const live = new Set<http.ClientRequest>();
  const prefix = Buffer.from(`/${options.secret}/`);
  const server = http.createServer((request, response) => {
    const url = Buffer.from(request.url ?? '');
    const head = url.subarray(0, prefix.length);
    if (head.length !== prefix.length || !timingSafeEqual(head, prefix)) {
      request.resume();
      return respond(response, 403, 'This request is not from the call this server belongs to.');
    }
    // Keeps the slash that ends the prefix, so the target starts with `/`.
    const target = url.subarray(prefix.length - 1).toString();
    void handle(request, response, target, options, () => closed, live).catch(() => {
      if (!response.headersSent) respond(response, 502, 'The request could not be sent.');
      else response.destroy();
    });
  });
  server.headersTimeout = 30_000;
  // Packs stream for as long as they take; an idle connection is cut instead.
  server.requestTimeout = 0;
  server.timeout = IDLE_TIMEOUT_MS;
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    port: (server.address() as { port: number }).port,
    close: async () => {
      closed = true;
      for (const upstream of live) upstream.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function handle(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  target: string,
  options: GitHubGitServerOptions,
  isClosed: () => boolean,
  live: Set<http.ClientRequest>
): Promise<void> {
  const method = request.method ?? 'GET';
  const shape = gitPathShape(target);
  const record = (reason: GitHubRequestRecord['reason'], attached: boolean, status: number): void =>
    options.onRequest({ host: GITHUB_GIT_HOST, method, shape, reason, attached, status });
  const decision = classifyGitHubGitRequest({ method, target }, 'read', options.scope);
  if (!options.allowed) {
    request.resume();
    record('refused-host', false, 403);
    return respond(response, 403, `${GITHUB_GIT_HOST} is not in the sandbox network allowlist.`);
  }
  if (Number(request.headers['content-length'] ?? 0) > MAX_REQUEST_BODY_BYTES) {
    request.resume();
    record('too-large', false, 413);
    return respond(response, 413, 'The request body is too large to send from inside the sandbox.');
  }
  const login = decision.attach ? await options.login() : null;
  // The call may have ended while the login was read; nothing is sent for it then.
  if (isClosed()) {
    request.resume();
    record(decision.reason, false, 503);
    return respond(response, 503, 'The call has ended.');
  }
  const headers = forwardedHeaders(request.headers);
  if (login !== null) headers.authorization = `Basic ${Buffer.from(`x-access-token:${login}`).toString('base64')}`;
  // Each request is recorded once, however its answer ends.
  let recorded = false;
  const recordOnce = (reason: GitHubRequestRecord['reason'], attached: boolean, status: number): void => {
    if (recorded) return;
    recorded = true;
    record(reason, attached, status);
  };
  let answered: number | undefined;
  await new Promise<void>((resolve, reject) => {
    const upstream = (options.send ?? https.request)({
      host: GITHUB_GIT_HOST,
      port: 443,
      servername: GITHUB_GIT_HOST,
      method,
      // The destination is always github.com: the target is the one the classifier rebuilt, else the client's.
      path: decision.target ?? target,
      headers,
    });
    live.add(upstream);
    upstream.on('close', () => live.delete(upstream));
    // git gone mid-answer: nothing is left to send it to.
    response.on('close', () => {
      if (!response.writableFinished) upstream.destroy();
    });
    let tooLarge = false;
    let size = 0;
    upstream.setTimeout(IDLE_TIMEOUT_MS, () => upstream.destroy(new Error('timed out')));
    upstream.on('error', error => {
      if (response.headersSent) {
        recordOnce(decision.reason, login !== null, answered ?? 502);
        response.destroy();
        resolve();
        return;
      }
      if (tooLarge) {
        // The cap trips mid-stream, so the request, login and all, is already with github.com.
        recordOnce('too-large', login !== null, 413);
        respond(response, 413, 'The request body is too large to send from inside the sandbox.');
        resolve();
        return;
      }
      recordOnce(decision.reason, false, 502);
      reject(error);
    });
    // The app follows no redirect: it goes back to git as is.
    upstream.on('response', answer => {
      const status = answer.statusCode ?? 502;
      answered = status;
      response.writeHead(status, answer.statusMessage, returnedHeaders(answer.headers));
      answer.pipe(response);
      answer.on('end', () => {
        recordOnce(decision.reason, login !== null, status);
        resolve();
      });
      answer.on('error', () => {
        recordOnce(decision.reason, login !== null, status);
        response.destroy();
        resolve();
      });
    });
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_REQUEST_BODY_BYTES) return;
      tooLarge = true;
      request.unpipe(upstream);
      upstream.destroy(new Error('request body too large'));
    });
    request.pipe(upstream);
  });
}

/** Only `FORWARDED_REQUEST_HEADERS`, less any the client's Connection header names, and github.com as the host. */
function forwardedHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const hopByHop = new Set(
    String(incoming.connection ?? '')
      .split(',')
      .map(name => name.trim().toLowerCase())
  );
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && !hopByHop.has(name) && FORWARDED_REQUEST_HEADERS.has(name)) headers[name] = value;
  }
  headers.host = GITHUB_GIT_HOST;
  return headers;
}
