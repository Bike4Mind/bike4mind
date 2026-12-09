import type { KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';
import { CHANNEL_PREFIX_BYTES, DEFAULT_LIMITS, type RelayLimits } from './limits.ts';
import { type RejectReason, type RelayLogger, type SocketRole, stdoutLogger } from './log.ts';
import {
  CloseCode,
  MAX_CHANNEL_ID,
  RELAY_SUBPROTOCOL,
  UUID_PATTERN,
  clientControlMessage,
  hostControlMessage,
  outbound,
  parseControl,
  prefixChannel,
  readSubprotocolOffer,
  splitChannel,
} from './protocol.ts';
import { KeyedRateLimiter, TokenBucket } from './rateLimiter.ts';
import { type TicketClaims, TicketReplayGuard, TicketVerifier, checkTicketBinding } from './ticket.ts';

/**
 * The relay: one HTTP listener serving `GET /health` and two WebSocket endpoints.
 *
 * - `wss /v1/host` (ticket role `host`): one socket per (account, hostId); a newer one replaces the
 *   older with 4409. Binary frames carry a 4-byte big-endian channel id.
 * - `wss /v1/client?hostId=<uuid>` (ticket role `client`): one socket is one channel to that host.
 *   Binary frames are unprefixed. With no host online it gets `hostOffline` and 4404.
 *
 * Routing is keyed by the ticket's account, so a socket only ever reaches the same account's hosts.
 * The relay never parses, buffers or retries payloads: a send that would queue more than the
 * per-socket cap closes that channel with 4413. `/v1/pair` (pairing rendezvous) is not served yet.
 */

type Identity = {
  userId: string;
  role: SocketRole;
  hostId: string;
  /** The ticket's deviceId; required on client sockets, kept on host sockets for reauth matching. */
  deviceId: string | undefined;
};

type Counters = { bytesIn: number; bytesOut: number; messagesIn: number; messagesOut: number };

type ConnBase = Identity & {
  ws: WebSocket;
  connectedAt: number;
  reauthDeadline: number;
  missedPings: number;
  control: TokenBucket;
  counters: Counters;
  /** Set once the relay has decided to close this socket; routing ignores it from then on. */
  closing: { code: number } | undefined;
  detached: boolean;
};

type HostConn = ConnBase & {
  role: 'host';
  channels: Map<number, ClientConn>;
  nextChannelId: number;
};

type ClientConn = ConnBase & {
  role: 'client';
  deviceId: string;
  host: HostConn | undefined;
  channelId: number;
};

type Conn = HostConn | ClientConn;

type Route = { role: SocketRole; claims: TicketClaims };

type UpgradeDecision =
  { ok: true; route: Route } | { ok: false; status: number; reason: RejectReason; userId?: string };

export type RelayServerOptions = {
  /** P-256 public keys that verify ticket signatures. Empty refuses every upgrade with 503. */
  publicKeys: readonly KeyObject[];
  /** The environment this relay serves; tickets must carry it as `env`. */
  env: string;
  logger?: RelayLogger;
  limits?: Partial<RelayLimits>;
  now?: () => number;
  /** How long `shutdown` waits for sockets to finish their close handshake before dropping them (ms). */
  shutdownGraceMs?: number;
};

export type RelayStats = { sockets: number; hosts: number; clients: number };

export type RelayServer = {
  readonly httpServer: Server;
  /** Resolves with the bound port (pass 0 for an ephemeral one). */
  listen(port: number, host?: string): Promise<number>;
  /** Health turns 503, new upgrades are refused, every socket closes with 1001, then the listener closes. */
  shutdown(): Promise<void>;
  stats(): RelayStats;
};

const hostKey = (userId: string, hostId: string) => `${userId}\u0000${hostId}`;
const deviceKey = (userId: string, deviceId: string) => `${userId}\u0000${deviceId}`;

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function rejectUpgrade(socket: Duplex, status: number): void {
  // Destroy only once the status line is flushed, or the peer sees a reset instead of the status.
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Close codes ws sends when it fails a connection for a peer's protocol violation. */
function closeCodeForWsError(code: string | undefined): number {
  if (code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') return CloseCode.tooBig;
  if (code === 'WS_ERR_INVALID_UTF8') return CloseCode.invalidPayload;
  return CloseCode.protocolError;
}

function parseRequestUrl(raw: string | undefined): URL | undefined {
  try {
    return new URL(raw ?? '/', 'http://relay.invalid');
  } catch {
    return undefined;
  }
}

export function createRelayServer(options: RelayServerOptions): RelayServer {
  const limits: RelayLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const log = options.logger ?? stdoutLogger;
  const now = options.now ?? Date.now;
  // No keys: a stage deployed before its key is provisioned. Stay up and refuse every upgrade.
  const verifier =
    options.publicKeys.length > 0
      ? new TicketVerifier({
          publicKeys: options.publicKeys,
          expectedEnv: options.env,
          maxLifetimeSeconds: limits.maxTicketLifetimeSeconds,
          clockSkewSeconds: limits.clockSkewSeconds,
          maxTicketLength: limits.maxTicketLength,
          now,
        })
      : undefined;
  const shutdownGraceMs = options.shutdownGraceMs ?? 5_000;

  const hosts = new Map<string, HostConn>();
  const deviceSockets = new Map<string, number>();
  const accountSockets = new Map<string, number>();
  const conns = new Set<Conn>();
  const replayGuard = new TicketReplayGuard(limits.maxTrackedTicketIds);
  const connectLimiter = new KeyedRateLimiter(limits.connectAttemptsPerAccount);
  let draining = false;

  const wsOptions = {
    noServer: true,
    clientTracking: false,
    // Payloads are ciphertext, so compression would only cost memory.
    perMessageDeflate: false,
    handleProtocols: (protocols: Set<string>) => (protocols.has(RELAY_SUBPROTOCOL) ? RELAY_SUBPROTOCOL : false),
  } as const;
  const hostWss = new WebSocketServer({ ...wsOptions, maxPayload: limits.maxBinaryMessageBytes });
  // Client frames gain the channel prefix on the way to the host; capping them 4 bytes lower keeps
  // every message on the wire within maxBinaryMessageBytes in both directions.
  const clientWss = new WebSocketServer({
    ...wsOptions,
    maxPayload: limits.maxBinaryMessageBytes - CHANNEL_PREFIX_BYTES,
  });

  const httpServer = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(draining ? 503 : 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ status: draining ? 'draining' : 'ok' }));
      return;
    }
    res.writeHead(404).end();
  });

  // ---- upgrade: authenticate before any WebSocket exists ----

  function authorize(req: IncomingMessage): UpgradeDecision {
    if (draining) return { ok: false, status: 503, reason: 'draining' };
    if (!verifier) return { ok: false, status: 503, reason: 'notConfigured' };
    if (conns.size >= limits.maxConnections) return { ok: false, status: 503, reason: 'atCapacity' };

    const url = parseRequestUrl(req.url);
    if (!url) return { ok: false, status: 400, reason: 'badRequest' };
    let expectedHostId: string | undefined;
    let role: SocketRole;
    if (url.pathname === '/v1/host') {
      role = 'host';
    } else if (url.pathname === '/v1/client') {
      role = 'client';
      expectedHostId = url.searchParams.get('hostId')?.toLowerCase();
      if (!expectedHostId || !UUID_PATTERN.test(expectedHostId))
        return { ok: false, status: 400, reason: 'badRequest' };
    } else {
      return { ok: false, status: 404, reason: 'unknownPath' };
    }

    const offer = readSubprotocolOffer(req.headers['sec-websocket-protocol']);
    if (!offer) return { ok: false, status: 401, reason: 'noTicket' };

    const verified = verifier.verify(offer.ticket);
    if (!verified.ok) return { ok: false, status: 401, reason: verified.reason };
    const claims = verified.claims;

    const bound = checkTicketBinding(
      claims,
      role === 'host' ? { role: 'host' } : { role: 'client', hostId: expectedHostId ?? '' }
    );
    if (!bound.ok) return { ok: false, status: 403, reason: bound.reason, userId: claims.sub };

    if ((accountSockets.get(claims.sub) ?? 0) >= limits.maxSocketsPerAccount) {
      return { ok: false, status: 429, reason: 'accountLimit', userId: claims.sub };
    }
    const at = now();
    if (!connectLimiter.take(claims.sub, at))
      return { ok: false, status: 429, reason: 'rateLimited', userId: claims.sub };

    const consumed = replayGuard.consume(claims.jti, verifier.forgetAfterMs(claims));
    if (consumed === 'replayed') return { ok: false, status: 401, reason: 'replayed', userId: claims.sub };
    if (consumed === 'full') return { ok: false, status: 503, reason: 'replayStoreFull', userId: claims.sub };

    return { ok: true, route: { role, claims } };
  }

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const decision = authorize(req);
    if (!decision.ok) {
      log({ event: 'reject', status: decision.status, reason: decision.reason, userId: decision.userId });
      rejectUpgrade(socket, decision.status);
      return;
    }
    const { route } = decision;
    const wss = route.role === 'host' ? hostWss : clientWss;
    wss.handleUpgrade(req, socket, head, ws => attach(ws, route));
  });

  // ---- sending ----

  function send(conn: Conn, data: string | Buffer): void {
    conn.counters.messagesOut += 1;
    conn.counters.bytesOut += typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    conn.ws.send(data);
  }

  /** Forwards a data frame unless it would push the destination's queue past the cap. */
  function forward(destination: Conn, data: Buffer): boolean {
    if (destination.ws.bufferedAmount + data.length > limits.maxQueuedBytesPerSocket) return false;
    send(destination, data);
    return true;
  }

  // ---- lifecycle ----

  function closeConn(conn: Conn, code: number): void {
    // A socket the peer is already closing finishes on its own; onClose records the peer's code.
    if (conn.closing || conn.ws.readyState !== conn.ws.OPEN) return;
    conn.closing = { code };
    detach(conn);
    conn.ws.close(code);
  }

  function terminateConn(conn: Conn): void {
    if (!conn.closing) conn.closing = { code: 1006 };
    detach(conn);
    conn.ws.terminate();
  }

  /** Removes a socket from routing. Idempotent; runs as soon as either side starts closing. */
  function detach(conn: Conn): void {
    if (conn.detached) return;
    conn.detached = true;
    if (conn.role === 'host') {
      const key = hostKey(conn.userId, conn.hostId);
      if (hosts.get(key) === conn) hosts.delete(key);
      for (const client of conn.channels.values()) {
        client.host = undefined;
        if (!client.closing) send(client, outbound.hostOffline());
        closeConn(client, CloseCode.hostOffline);
      }
      conn.channels.clear();
      return;
    }
    const host = conn.host;
    conn.host = undefined;
    if (host && host.channels.get(conn.channelId) === conn) {
      host.channels.delete(conn.channelId);
      if (!host.detached) send(host, outbound.close(conn.channelId, conn.closing?.code ?? CloseCode.normal));
    }
    const key = deviceKey(conn.userId, conn.deviceId);
    const remaining = (deviceSockets.get(key) ?? 1) - 1;
    if (remaining > 0) deviceSockets.set(key, remaining);
    else deviceSockets.delete(key);
  }

  function attach(ws: WebSocket, route: Route): void {
    const at = now();
    const { claims } = route;
    const base = {
      ws,
      userId: claims.sub,
      hostId: claims.hostId ?? '',
      connectedAt: at,
      reauthDeadline: at + limits.reauthIntervalMs,
      missedPings: 0,
      control: new TokenBucket(limits.controlMessagesPerSocket, at),
      counters: { bytesIn: 0, bytesOut: 0, messagesIn: 0, messagesOut: 0 },
      closing: undefined,
      detached: false,
    };
    const conn: Conn =
      route.role === 'host'
        ? { ...base, role: 'host', deviceId: claims.deviceId, channels: new Map(), nextChannelId: 1 }
        : { ...base, role: 'client', deviceId: claims.deviceId ?? '', host: undefined, channelId: 0 };

    conns.add(conn);
    accountSockets.set(conn.userId, (accountSockets.get(conn.userId) ?? 0) + 1);
    ws.on('message', (data, isBinary) => onMessage(conn, toBuffer(data), isBinary));
    ws.on('pong', () => {
      conn.missedPings = 0;
    });
    // ws reports a peer protocol violation (oversized or malformed frame) as an error, then closes.
    ws.on('error', (error: Error & { code?: string }) => {
      if (conn.closing) return;
      conn.closing = { code: closeCodeForWsError(error.code) };
      detach(conn);
    });
    ws.on('close', (peerCode: number) => onClose(conn, peerCode));

    log(
      conn.role === 'host'
        ? { event: 'connect', role: 'host', userId: conn.userId, hostId: conn.hostId }
        : { event: 'connect', role: 'client', userId: conn.userId, hostId: conn.hostId, deviceId: conn.deviceId }
    );

    if (conn.role === 'host') attachHost(conn);
    else attachClient(conn);
  }

  function attachHost(host: HostConn): void {
    const key = hostKey(host.userId, host.hostId);
    const previous = hosts.get(key);
    hosts.set(key, host);
    if (previous) closeConn(previous, CloseCode.replaced);
  }

  function attachClient(client: ClientConn): void {
    const key = deviceKey(client.userId, client.deviceId);
    const deviceCount = deviceSockets.get(key) ?? 0;
    if (deviceCount >= limits.maxClientSocketsPerDevice) {
      // Not yet counted against the device, so detach must not decrement.
      client.detached = true;
      client.closing = { code: CloseCode.limit };
      client.ws.close(CloseCode.limit);
      return;
    }
    deviceSockets.set(key, deviceCount + 1);

    const host = hosts.get(hostKey(client.userId, client.hostId));
    if (!host) {
      send(client, outbound.hostOffline());
      closeConn(client, CloseCode.hostOffline);
      return;
    }
    if (host.channels.size >= limits.maxChannelsPerHost) {
      closeConn(client, CloseCode.limit);
      return;
    }
    if (host.nextChannelId > MAX_CHANNEL_ID) {
      // Channel ids are never reused on a host socket. After 2^32 channels the host must reconnect,
      // which starts a fresh id space; practically unreachable.
      closeConn(client, CloseCode.hostOffline);
      closeConn(host, CloseCode.goingAway);
      return;
    }
    client.channelId = host.nextChannelId;
    host.nextChannelId += 1;
    client.host = host;
    host.channels.set(client.channelId, client);
    send(host, outbound.open(client.channelId, client.deviceId));
  }

  function onClose(conn: Conn, peerCode: number): void {
    conns.delete(conn);
    const accountCount = (accountSockets.get(conn.userId) ?? 1) - 1;
    if (accountCount > 0) accountSockets.set(conn.userId, accountCount);
    else accountSockets.delete(conn.userId);
    const initiator = conn.closing ? 'relay' : 'peer';
    if (!conn.closing) conn.closing = { code: peerCode };
    detach(conn);
    const { counters } = conn;
    log({
      event: 'disconnect',
      role: conn.role,
      userId: conn.userId,
      hostId: conn.hostId,
      ...(conn.role === 'client' ? { deviceId: conn.deviceId } : {}),
      code: conn.closing.code,
      initiator,
      durationMs: now() - conn.connectedAt,
      bytesIn: counters.bytesIn,
      bytesOut: counters.bytesOut,
      messagesIn: counters.messagesIn,
      messagesOut: counters.messagesOut,
    });
  }

  // ---- inbound ----

  function onMessage(conn: Conn, data: Buffer, isBinary: boolean): void {
    conn.counters.messagesIn += 1;
    conn.counters.bytesIn += data.length;
    conn.missedPings = 0;
    if (conn.closing) return;
    if (!isBinary) {
      onControl(conn, data);
      return;
    }
    if (conn.role === 'host') {
      const frame = splitChannel(data);
      if (!frame) {
        closeConn(conn, CloseCode.protocolError);
        return;
      }
      const client = conn.channels.get(frame.ch);
      // A frame for a channel that just closed is a normal race, not an error.
      if (!client || client.closing) return;
      if (!forward(client, frame.payload)) closeConn(client, CloseCode.backpressure);
      return;
    }
    const host = conn.host;
    if (!host || host.closing) return;
    if (!forward(host, prefixChannel(conn.channelId, data))) closeConn(conn, CloseCode.backpressure);
  }

  function onControl(conn: Conn, data: Buffer): void {
    if (data.length > limits.maxControlMessageBytes) {
      closeConn(conn, CloseCode.tooBig);
      return;
    }
    if (!conn.control.take(now())) {
      closeConn(conn, CloseCode.limit);
      return;
    }
    if (conn.role === 'host') {
      const message = parseControl(hostControlMessage, data);
      if (!message) return closeConn(conn, CloseCode.protocolError);
      switch (message.t) {
        case 'ping':
          return send(conn, outbound.pong());
        case 'reauth':
          return reauth(conn, message.ticket);
        case 'close': {
          const client = conn.channels.get(message.ch);
          if (!client) return;
          // Unregister first so the client's detach does not echo a close back to the host.
          conn.channels.delete(message.ch);
          client.host = undefined;
          return closeConn(client, message.code ?? CloseCode.normal);
        }
      }
    }
    const message = parseControl(clientControlMessage, data);
    if (!message) return closeConn(conn, CloseCode.protocolError);
    switch (message.t) {
      case 'ping':
        return send(conn, outbound.pong());
      case 'reauth':
        return reauth(conn, message.ticket);
      case 'presence': {
        if (message.hostIds.length > limits.maxPresenceHostIds) return closeConn(conn, CloseCode.limit);
        const online = message.hostIds.filter(hostId => hosts.has(hostKey(conn.userId, hostId)));
        return send(conn, outbound.presence(online));
      }
    }
  }

  /** A fresh ticket for the same identity extends the socket's life by one reauth window. */
  function reauth(conn: Conn, ticket: string): void {
    // Unreachable without keys (no socket is ever admitted), but closing beats a non-null assertion.
    if (!verifier) return closeConn(conn, CloseCode.unauthorized);
    const verified = verifier.verify(ticket);
    if (!verified.ok) return closeConn(conn, CloseCode.unauthorized);
    const { claims } = verified;
    const sameIdentity =
      claims.sub === conn.userId &&
      claims.role === conn.role &&
      (claims.hostId ?? '') === conn.hostId &&
      claims.deviceId === conn.deviceId;
    if (!sameIdentity) return closeConn(conn, CloseCode.unauthorized);
    const consumed = replayGuard.consume(claims.jti, verifier.forgetAfterMs(claims));
    if (consumed === 'replayed') return closeConn(conn, CloseCode.unauthorized);
    // A full store is transient, not a verdict on the socket's identity.
    if (consumed === 'full') return closeConn(conn, CloseCode.tryAgainLater);
    conn.reauthDeadline = now() + limits.reauthIntervalMs;
    send(conn, outbound.reauthOk());
  }

  // ---- timers ----

  const sweepTimer = setInterval(() => {
    const at = now();
    for (const conn of conns) {
      if (!conn.closing && at > conn.reauthDeadline) closeConn(conn, CloseCode.unauthorized);
    }
    replayGuard.sweep(at);
    connectLimiter.sweep(at);
  }, limits.sweepIntervalMs);
  sweepTimer.unref();

  const pingTimer = setInterval(() => {
    for (const conn of conns) {
      if (conn.missedPings >= limits.maxMissedPings) {
        terminateConn(conn);
        continue;
      }
      conn.missedPings += 1;
      conn.ws.ping();
    }
  }, limits.pingIntervalMs);
  pingTimer.unref();

  // ---- public surface ----

  return {
    httpServer,
    listen(port, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          const address = httpServer.address();
          const bound = typeof address === 'object' && address ? address.port : port;
          log({ event: 'listening', port: bound, ticketKeys: options.publicKeys.length });
          resolve(bound);
        });
      });
    },
    async shutdown() {
      if (draining) return;
      draining = true;
      log({ event: 'draining', sockets: conns.size });
      clearInterval(sweepTimer);
      clearInterval(pingTimer);
      // Clients first, so they hear 1001 (relay going away) rather than 4404 from their host leaving.
      for (const conn of conns) if (conn.role === 'client') closeConn(conn, CloseCode.goingAway);
      for (const conn of conns) closeConn(conn, CloseCode.goingAway);
      const deadline = Date.now() + shutdownGraceMs;
      while (conns.size > 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      for (const conn of conns) conn.ws.terminate();
      await new Promise<void>(resolve => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
      log({ event: 'stopped' });
    },
    stats() {
      let clients = 0;
      for (const conn of conns) if (conn.role === 'client') clients += 1;
      return { sockets: conns.size, hosts: hosts.size, clients };
    },
  };
}
