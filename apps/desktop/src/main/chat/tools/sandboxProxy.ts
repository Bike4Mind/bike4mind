import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { dirname, join } from 'node:path';

/**
 * Loopback filtering proxy for network access from inside the shell sandbox (design:
 * docs/sandbox-network-design.md, sections 4.1, 4.3, 4.4 and 4.8).
 *
 * Plain HTTP requests are forwarded and `CONNECT` becomes a byte tunnel, with no TLS
 * interception. Every connection is matched against an injected allowlist and recorded in
 * `sandbox-network-log.jsonl`. Not imported by the app yet: routing, launch wiring and the
 * allowlist store arrive in later steps.
 */

export const SANDBOX_NETWORK_LOG_FILE = 'sandbox-network-log.jsonl';

/** Ports the sandbox profile refuses on loopback (ssh and VNC); the proxy never listens on them. */
const REFUSED_LISTEN_PORTS = new Set([22, 5900]);
const HTTPS_PORT = 443;
const HTTP_PORT = 80;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_TUNNELS_PER_CALL = 32;
const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
const MAX_LISTEN_ATTEMPTS = 8;

/** A host the sandbox may reach. `host` is an exact name or a `*.suffix` pattern. */
export type AllowedHost = {
  host: string;
  /** Also allow plain HTTP (port 80) to this host. HTTPS (443) is always allowed. */
  allowPlainHttp?: boolean;
};

/** Whose request this is; resolved from the per-call credential. */
export type SandboxCallIdentity = {
  sessionId: string;
  callId: string;
  project?: string;
};

export type SandboxProxyDecision = 'allowed' | 'refused-host' | 'refused-port' | 'refused-address' | 'refused-limit';

export type SandboxNetworkLogEntry = {
  /** ISO. */
  ts: string;
  sessionId: string;
  callId: string;
  project?: string;
  host: string;
  port: number;
  kind: 'connect' | 'http';
  decision: SandboxProxyDecision | 'failed';
  /** Plain HTTP only. Never the path or headers. */
  method?: string;
  bytesToServer: number;
  bytesFromServer: number;
  durationMs: number;
};

export type SandboxProxyOptions = {
  /** Read on every request, so a later store can change the list while the proxy runs. */
  getAllowlist: () => readonly AllowedHost[];
  /** The app's data folder; the log is written inside it. */
  dataDirectory: string;
  now?: () => number;
  idleTimeoutMs?: number;
  maxTunnelsPerCall?: number;
  logMaxBytes?: number;
  warn?: (message: string) => void;
  /** Name resolution, injectable for tests. Returns every address of the name. */
  resolveHost?: (host: string) => Promise<string[]>;
  /** Where to actually connect once a target is approved. Tests point 80/443 at local servers. */
  redirectDial?: (address: string, port: number) => { address: string; port: number };
};

export type SandboxProxy = {
  readonly port: number;
  /** Register a call and get the proxy URL to hand to the command. */
  registerCall: (identity: SandboxCallIdentity) => string;
  revokeCall: (callId: string) => void;
  close: () => Promise<void>;
};

type Target = { host: string; port: number };

// ---------------------------------------------------------------------------
// Host and address rules
// ---------------------------------------------------------------------------

function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

function matchesHost(pattern: string, host: string): boolean {
  const candidate = normalizeHost(pattern);
  if (candidate.startsWith('*.')) return host.endsWith(candidate.slice(1)) && host.length > candidate.length - 1;
  return candidate === host;
}

/** The allowlist entry for this exact host, or undefined. */
export function findAllowedHost(allowlist: readonly AllowedHost[], host: string): AllowedHost | undefined {
  const normalized = normalizeHost(host);
  const matches = allowlist.filter(entry => matchesHost(entry.host, normalized));
  const first = matches[0];
  if (!first) return undefined;
  // An exact entry wins over a wildcard, and any matching entry may opt in to plain HTTP, so the
  // order of the injected list never changes policy.
  const exact = matches.find(entry => isExactEntry(entry, normalized));
  return { host: (exact ?? first).host, allowPlainHttp: matches.some(entry => entry.allowPlainHttp === true) };
}

/** Port 443 is allowed for any listed host; port 80 only where the entry opts in to plain HTTP. */
export function isPortAllowed(entry: AllowedHost, port: number): boolean {
  if (port === HTTPS_PORT) return true;
  return port === HTTP_PORT && entry.allowPlainHttp === true;
}

/** True when the entry names exactly this host, not through a `*.` pattern. */
function isExactEntry(entry: AllowedHost, host: string): boolean {
  return normalizeHost(entry.host) === normalizeHost(host);
}

export function isIpLiteral(host: string): boolean {
  return net.isIP(normalizeHost(host)) !== 0;
}

function ipv4IsPrivate(address: string): boolean {
  const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** The eight 16-bit groups of an IPv6 address, or undefined when it does not parse. */
function ipv6Groups(address: string): number[] | undefined {
  let text = address;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.split('.').map(Number);
    text = `${text.slice(0, -dotted.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail, ...extra] = text.split('::');
  if (extra.length > 0) return undefined;
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - front.length - back.length;
  if (fill < 0 || (tail === undefined && front.length !== 8)) return undefined;
  const groups = [...front, ...Array<string>(fill).fill('0'), ...back].map(group => parseInt(group, 16));
  return groups.length === 8 && groups.every(group => Number.isInteger(group)) ? groups : undefined;
}

function embeddedIpv4(high: number, low: number): string {
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** Loopback, link-local, private, unspecified and multicast addresses, for IPv4 and IPv6. */
export function isPrivateAddress(address: string): boolean {
  const normalized = normalizeHost(address);
  if (net.isIPv4(normalized)) return ipv4IsPrivate(normalized);
  const groups = net.isIPv6(normalized) ? ipv6Groups(normalized) : undefined;
  if (!groups) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const leadingZeros = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (leadingZeros && g5 === 0 && g6 === 0 && g7 <= 1) return true; // :: and ::1
  // IPv4-mapped, IPv4-compatible and NAT64 forms carry an IPv4 address.
  if (leadingZeros && (g5 === 0xffff || g5 === 0)) return ipv4IsPrivate(embeddedIpv4(g6, g7));
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return ipv4IsPrivate(embeddedIpv4(g6, g7));
  }
  if (g0 === 0x2002) return ipv4IsPrivate(embeddedIpv4(g1, g2)); // 6to4
  return (
    (g0 & 0xfe00) === 0xfc00 || // unique local
    (g0 & 0xffc0) === 0xfe80 || // link-local
    (g0 & 0xffc0) === 0xfec0 || // site-local
    (g0 & 0xff00) === 0xff00 // multicast
  );
}

// ---------------------------------------------------------------------------
// Connection log
// ---------------------------------------------------------------------------

/** One JSON line per connection, 0600, rotated to `.1.jsonl` like the approval log. Never rejects. */
class NetworkLog {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly maxBytes: number,
    private readonly warn: (message: string) => void
  ) {}

  append(entry: SandboxNetworkLogEntry): Promise<void> {
    this.chain = this.chain.then(() =>
      this.write(entry).catch((error: unknown) => {
        this.warn(`SANDBOX-NET: could not write the network log: ${String(error)}`);
      })
    );
    return this.chain;
  }

  flush(): Promise<void> {
    return this.chain;
  }

  private get rotatedPath(): string {
    return `${this.filePath.slice(0, -'.jsonl'.length)}.1.jsonl`;
  }

  private async write(entry: SandboxNetworkLogEntry): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    await mkdir(dirname(this.filePath), { recursive: true });
    const size = await stat(this.filePath).then(
      info => info.size,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return 0;
        throw error;
      }
    );
    if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) {
      await rename(this.filePath, this.rotatedPath).catch((error: NodeJS.ErrnoException) => {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code ?? '')) throw error;
      });
    }
    await appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
  }
}

// ---------------------------------------------------------------------------
// Request parsing helpers
// ---------------------------------------------------------------------------

function parseProxyAuthorization(header: string | undefined): string | undefined {
  const match = /^Basic\s+(.+)$/i.exec(header ?? '');
  if (!match?.[1]) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon === -1 ? decoded : decoded.slice(0, colon);
}

function parseAuthority(authority: string, defaultPort: number): Target | undefined {
  const match = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d{1,5}))?$/.exec(authority);
  if (!match) return undefined;
  const host = normalizeHost(match[1] ?? match[2] ?? '');
  const validHost = match[1] === undefined ? /^[a-z0-9._-]+$/.test(host) : net.isIPv6(host);
  if (!validHost) return undefined;
  const port = match[3] ? Number(match[3]) : defaultPort;
  if (!host || port < 1 || port > 65535) return undefined;
  return { host, port };
}

function refusalBody(host: string): string {
  return `b4m sandbox: ${host} is not on the allowed network hosts\n`;
}

const HOP_BY_HOP_HEADERS = new Set([
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function forwardableHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const named = String(headers.connection ?? '')
    .split(',')
    .map(token => token.trim().toLowerCase());
  const forwarded: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(name) && !named.includes(name)) forwarded[name] = value;
  }
  return forwarded;
}

function writeRawResponse(socket: Duplex, status: number, reason: string, body: string, extra: string[] = []): void {
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    ...extra,
  ];
  socket.end(`${head.join('\r\n')}\r\n\r\n${body}`);
}

// ---------------------------------------------------------------------------
// The proxy
// ---------------------------------------------------------------------------

type RegisteredCall = SandboxCallIdentity & {
  username: string;
  openTunnels: number;
  revoked: boolean;
  /** Cut every live connection of the call; run on revoke and on close. */
  teardowns: Set<() => void>;
};

type Check = { ok: true; address: string } | { ok: false; decision: SandboxProxyDecision };

type Counters = { toServer: number; fromServer: number };

export async function startSandboxProxy(options: SandboxProxyOptions): Promise<SandboxProxy> {
  const now = options.now ?? Date.now;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxTunnels = options.maxTunnelsPerCall ?? DEFAULT_MAX_TUNNELS_PER_CALL;
  const warn = options.warn ?? (() => {});
  const resolveHost =
    options.resolveHost ??
    (async (host: string) => (await lookup(host, { all: true, verbatim: true })).map(result => result.address));
  const redirectDial = options.redirectDial ?? ((address: string, port: number) => ({ address, port }));
  const log = new NetworkLog(
    join(options.dataDirectory, SANDBOX_NETWORK_LOG_FILE),
    options.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES,
    warn
  );
  const callsByUsername = new Map<string, RegisteredCall>();
  const callsById = new Map<string, RegisteredCall>();
  const openSockets = new Set<Duplex>();

  const authenticate = (header: string | undefined): RegisteredCall | undefined => {
    const username = parseProxyAuthorization(header);
    return username === undefined ? undefined : callsByUsername.get(username);
  };

  /** Host and port against the list, then the resolved address against the private ranges. */
  const checkTarget = async ({ host, port }: Target, plainHttp: boolean): Promise<Check> => {
    const entry = findAllowedHost(options.getAllowlist(), host);
    if (!entry) return { ok: false, decision: 'refused-host' };
    const literal = isIpLiteral(host);
    // An IP literal is only reachable when the list names that exact address.
    if (literal && !isExactEntry(entry, host)) return { ok: false, decision: 'refused-host' };
    if (!isPortAllowed(entry, port) || (plainHttp && port !== HTTP_PORT)) {
      return { ok: false, decision: 'refused-port' };
    }
    const exact = isExactEntry(entry, host);
    const addresses = literal ? [normalizeHost(host)] : await resolveHost(host).catch(() => []);
    const address = addresses[0];
    if (!address) return { ok: false, decision: 'refused-address' };
    if (!exact && addresses.some(isPrivateAddress)) return { ok: false, decision: 'refused-address' };
    return { ok: true, address };
  };

  const record = (
    call: RegisteredCall,
    target: Target,
    kind: 'connect' | 'http',
    decision: SandboxNetworkLogEntry['decision'],
    startedAt: number,
    counters: Counters,
    method?: string
  ): void => {
    void log.append({
      ts: new Date(startedAt).toISOString(),
      sessionId: call.sessionId,
      callId: call.callId,
      ...(call.project === undefined ? {} : { project: call.project }),
      host: target.host,
      port: target.port,
      kind,
      decision,
      ...(method === undefined ? {} : { method }),
      bytesToServer: counters.toServer,
      bytesFromServer: counters.fromServer,
      durationMs: Math.max(0, now() - startedAt),
    });
  };

  const revokeById = (callId: string): void => {
    const call = callsById.get(callId);
    if (!call) return;
    call.revoked = true;
    callsById.delete(callId);
    callsByUsername.delete(call.username);
    for (const teardown of [...call.teardowns]) teardown();
  };

  const server = http.createServer();
  server.on('error', error => warn(`SANDBOX-NET: proxy server error: ${String(error)}`));
  server.requestTimeout = 0;

  const refusalReason = (decision: SandboxProxyDecision): string =>
    decision === 'refused-limit' ? 'Too Many Requests' : 'Forbidden';

  server.on('request', (request, response) => {
    const startedAt = now();
    const call = authenticate(request.headers['proxy-authorization']);
    if (!call) {
      response.writeHead(407, {
        'Proxy-Authenticate': 'Basic realm="b4m-sandbox"',
        'Content-Type': 'text/plain; charset=utf-8',
        Connection: 'close',
      });
      response.end('b4m sandbox: proxy credentials required\n');
      return;
    }
    void forwardHttp(call, request, response, startedAt).catch((error: unknown) => {
      warn(`SANDBOX-NET: http forward failed: ${String(error)}`);
      if (!response.headersSent) response.writeHead(502, { Connection: 'close' });
      response.end();
    });
  });

  const forwardHttp = async (
    call: RegisteredCall,
    request: http.IncomingMessage,
    response: http.ServerResponse,
    startedAt: number
  ): Promise<void> => {
    const counters: Counters = { toServer: 0, fromServer: 0 };
    const method = request.method ?? 'GET';
    let url: URL;
    try {
      url = new URL(request.url ?? '');
    } catch {
      response.writeHead(400, { Connection: 'close' });
      response.end('b4m sandbox: expected an absolute-form request\n');
      return;
    }
    if (url.protocol !== 'http:') {
      response.writeHead(400, { Connection: 'close' });
      response.end('b4m sandbox: only http:// goes through here; use CONNECT for https\n');
      return;
    }
    const target: Target = { host: normalizeHost(url.hostname), port: Number(url.port) || HTTP_PORT };
    // eslint-disable-next-line prefer-const -- read by the closures below before its single assignment
    let upstream: http.ClientRequest | undefined;
    let recorded = false;
    const finish = (decision: SandboxNetworkLogEntry['decision']): void => {
      if (recorded) return;
      recorded = true;
      call.teardowns.delete(teardown);
      record(call, target, 'http', decision, startedAt, counters, method);
    };
    const teardown = (): void => {
      upstream?.destroy();
      response.destroy();
      finish('failed');
    };
    call.teardowns.add(teardown);
    // Registered before the first await so a client that leaves during name resolution is noticed.
    response.on('close', () => {
      if (!response.writableFinished) upstream?.destroy();
      finish('failed');
    });
    const check = await checkTarget(target, true);
    if (recorded || call.revoked) {
      finish('failed');
      return;
    }
    if (!check.ok) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      response.end(refusalBody(target.host));
      finish(check.decision);
      return;
    }
    const dial = redirectDial(check.address, target.port);
    const headers = forwardableHeaders(request.headers);
    // Node chunks a body only for methods that normally carry one; keep the client's framing explicit.
    if (request.headers['transfer-encoding'] && !request.headers['content-length']) {
      headers['transfer-encoding'] = 'chunked';
    }
    upstream = http.request({
      host: dial.address,
      port: dial.port,
      method,
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, host: url.host },
      agent: false,
    });
    upstream.setTimeout(idleTimeoutMs, () => upstream?.destroy(new Error('idle timeout')));
    request.on('data', (chunk: Buffer) => {
      counters.toServer += chunk.length;
    });
    upstream.on('response', upstreamResponse => {
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        forwardableHeaders(upstreamResponse.headers)
      );
      upstreamResponse.on('data', (chunk: Buffer) => {
        counters.fromServer += chunk.length;
      });
      upstreamResponse.on('end', () => finish('allowed'));
      upstreamResponse.on('error', () => {
        finish('failed');
        response.destroy();
      });
      upstreamResponse.pipe(response);
    });
    upstream.on('error', () => {
      finish('failed');
      // A cut-off body must read as an error to the client, not as a short but complete one.
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(502, { Connection: 'close' });
      response.end();
    });
    request.pipe(upstream);
  };

  server.on('connect', (request, clientSocket: Duplex, head: Buffer) => {
    const startedAt = now();
    openSockets.add(clientSocket);
    clientSocket.once('close', () => openSockets.delete(clientSocket));
    clientSocket.on('error', () => clientSocket.destroy());
    const call = authenticate(request.headers['proxy-authorization']);
    if (!call) {
      writeRawResponse(
        clientSocket,
        407,
        'Proxy Authentication Required',
        'b4m sandbox: proxy credentials required\n',
        ['Proxy-Authenticate: Basic realm="b4m-sandbox"']
      );
      return;
    }
    void tunnel(call, request.url ?? '', clientSocket, head, startedAt).catch((error: unknown) => {
      warn(`SANDBOX-NET: tunnel failed: ${String(error)}`);
      clientSocket.destroy();
    });
  });

  const tunnel = async (
    call: RegisteredCall,
    authority: string,
    clientSocket: Duplex,
    head: Buffer,
    startedAt: number
  ): Promise<void> => {
    const counters: Counters = { toServer: head.length, fromServer: 0 };
    const target = parseAuthority(authority, HTTPS_PORT);
    if (!target) {
      writeRawResponse(clientSocket, 400, 'Bad Request', 'b4m sandbox: bad CONNECT target\n');
      return;
    }
    if (call.openTunnels >= maxTunnels) {
      writeRawResponse(
        clientSocket,
        429,
        'Too Many Requests',
        'b4m sandbox: too many open connections for this call\n'
      );
      record(call, target, 'connect', 'refused-limit', startedAt, counters);
      return;
    }
    // The slot is taken before the first await, so a burst of CONNECTs cannot all pass the cap check.
    call.openTunnels += 1;
    let upstream: net.Socket | undefined;
    let established = false;
    let settled = false;
    const release = (): void => {
      settled = true;
      call.openTunnels -= 1;
      call.teardowns.delete(teardown);
    };
    const settle = (decision: SandboxNetworkLogEntry['decision']): void => {
      if (settled) return;
      release();
      if (upstream) openSockets.delete(upstream);
      clientSocket.destroy();
      upstream?.destroy();
      record(call, target, 'connect', decision, startedAt, counters);
    };
    const outcome = (): SandboxNetworkLogEntry['decision'] => (established ? 'allowed' : 'failed');
    const teardown = (): void => settle(outcome());
    call.teardowns.add(teardown);
    clientSocket.on('close', teardown);
    clientSocket.on('error', teardown);
    // The server socket allows half-open, so a client that hangs up mid-resolution only sends FIN.
    clientSocket.on('end', () => {
      if (!established) teardown();
    });

    const check = await checkTarget(target, false).catch((): Check => ({ ok: false, decision: 'refused-address' }));
    if (settled || call.revoked) {
      settle('failed');
      return;
    }
    if (!check.ok) {
      release();
      writeRawResponse(clientSocket, 403, refusalReason(check.decision), refusalBody(target.host));
      record(call, target, 'connect', check.decision, startedAt, counters);
      return;
    }
    try {
      const dial = redirectDial(check.address, target.port);
      upstream = net.connect({ host: dial.address, port: dial.port });
    } catch (error) {
      warn(`SANDBOX-NET: could not dial: ${String(error)}`);
      settle('failed');
      return;
    }
    const connected = upstream;
    openSockets.add(connected);
    connected.once('connect', () => {
      established = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) connected.write(head);
      clientSocket.on('data', (chunk: Buffer) => {
        counters.toServer += chunk.length;
      });
      connected.on('data', (chunk: Buffer) => {
        counters.fromServer += chunk.length;
      });
      clientSocket.pipe(connected);
      connected.pipe(clientSocket);
    });
    connected.setTimeout(idleTimeoutMs);
    connected.on('timeout', teardown);
    connected.on('error', () => {
      if (!established && !settled) {
        writeRawResponse(clientSocket, 502, 'Bad Gateway', 'b4m sandbox: could not connect\n');
      }
      teardown();
    });
    connected.on('close', teardown);
  };

  const port = await listenOnPermittedPort(server);

  return {
    port,
    registerCall: identity => {
      const username = `call-${randomToken()}`;
      revokeById(identity.callId);
      const call: RegisteredCall = { ...identity, username, openTunnels: 0, revoked: false, teardowns: new Set() };
      callsByUsername.set(username, call);
      callsById.set(identity.callId, call);
      return `http://${username}:x@127.0.0.1:${port}`;
    },
    revokeCall: revokeById,
    close: async () => {
      for (const socket of openSockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      // Destroyed sockets settle on a later tick; let their records queue before the final flush.
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      await log.flush();
    },
  };
}

function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64url');
}

/** The OS picks the port; reroll while it lands on one the sandbox profile refuses. */
async function listenOnPermittedPort(server: http.Server): Promise<number> {
  for (let attempt = 0; attempt < MAX_LISTEN_ATTEMPTS; attempt++) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address && typeof address === 'object' && !REFUSED_LISTEN_PORTS.has(address.port)) return address.port;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  throw new Error('sandbox proxy could not get a permitted port');
}
