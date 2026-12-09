import { randomBytes, randomUUID } from 'node:crypto';
import { connect as connectTcp } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { RelayLogEvent } from './log.ts';
import { CloseCode, RELAY_SUBPROTOCOL, prefixChannel } from './protocol.ts';
import { createRelayServer } from './server.ts';
import { type Harness, TEST_ENV, startHarness } from './testing/harness.ts';
import { createTicketSigner } from './testing/ticketSigner.ts';

const USER = 'user-a';
const OTHER_USER = 'user-b';

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function start(limits: Parameters<typeof startHarness>[0] = {}) {
  harness = await startHarness(limits);
  return harness;
}

const until = async (condition: () => boolean, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met within timeout');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

describe('health', () => {
  it('answers 200 while serving and 503 while draining', async () => {
    const h = await start();
    const ok = await fetch(`http://127.0.0.1:${h.port}/health`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: 'ok' });
    expect((await fetch(`http://127.0.0.1:${h.port}/anything-else`)).status).toBe(404);
  });
});

/** Sends a raw HTTP upgrade request and resolves with the status line the relay answers. */
const rawUpgrade = (port: number, path: string) =>
  new Promise<string>((resolve, reject) => {
    const socket = connectTcp(port, '127.0.0.1', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: relay\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
      );
    });
    let received = '';
    socket.on('data', chunk => {
      received += chunk.toString('latin1');
    });
    socket.on('close', () => resolve(received.split('\r\n')[0] ?? ''));
    socket.on('error', reject);
  });

describe('upgrade authentication', () => {
  it('answers 400 to an unparseable request path and keeps serving', async () => {
    const h = await start();
    for (const path of ['//', '//[', '//a%20b']) {
      expect(await rawUpgrade(h.port, path)).toBe('HTTP/1.1 400 Bad Request');
    }
    expect((await fetch(`http://127.0.0.1:${h.port}/health`)).status).toBe(200);
  });

  it('routes host ids case-insensitively', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId.toUpperCase());
    await h.client(USER, hostId);
    expect(await host.nextControl()).toMatchObject({ t: 'open', ch: 1 });
    const client = await h.client(USER, hostId);
    client.sendControl({ t: 'presence', hostIds: [hostId.toUpperCase()] });
    expect(await client.nextControl()).toEqual({ t: 'presence', online: [hostId] });
  });

  it('refuses unknown paths, including the not-yet-served pairing endpoint', async () => {
    const h = await start();
    const hostId = randomUUID();
    const ticket = h.ticket({ sub: USER, role: 'pair' });
    expect(await h.connect('/v1/pair?r=abc', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({
      ok: false,
      status: 404,
    });
    expect(await h.connect(`/v2/client?hostId=${hostId}`, [RELAY_SUBPROTOCOL])).toEqual({ ok: false, status: 404 });
  });

  it('refuses a socket with no ticket, or without the relay subprotocol', async () => {
    const h = await start();
    const ticket = h.ticket({ sub: USER, role: 'host', hostId: randomUUID() });
    expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL])).toEqual({ ok: false, status: 401 });
    expect(await h.connect('/v1/host', [`ticket.${ticket}`])).toEqual({ ok: false, status: 401 });
    expect(await h.connect('/v1/host', [])).toEqual({ ok: false, status: 401 });
  });

  it('refuses a client socket without a valid hostId query', async () => {
    const h = await start();
    const ticket = h.ticket({ sub: USER, role: 'client', hostId: randomUUID(), deviceId: randomUUID() });
    expect(await h.connect('/v1/client', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({ ok: false, status: 400 });
    expect(await h.connect('/v1/client?hostId=nope', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({
      ok: false,
      status: 400,
    });
  });

  it('refuses a forged, expired or wrong-environment ticket with 401', async () => {
    const h = await start();
    const hostId = randomUUID();
    const forged = `${h.ticket({ sub: USER, role: 'host', hostId }).slice(0, -4)}AAAA`;
    const expired = h.ticket({ sub: USER, role: 'host', hostId, expiresIn: -120 });
    const otherEnv = h.ticket({ sub: USER, role: 'host', hostId, env: 'https://elsewhere.example.test' });
    for (const ticket of [forged, expired, otherEnv]) {
      expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({ ok: false, status: 401 });
    }
    expect(h.logs.filter(event => event.event === 'reject').map(event => 'reason' in event && event.reason)).toEqual([
      'signature',
      'expired',
      'audience',
    ]);
  });

  it('refuses a ticket for another role or another host with 403', async () => {
    const h = await start();
    const hostId = randomUUID();
    const clientTicket = h.ticket({ sub: USER, role: 'client', hostId, deviceId: randomUUID() });
    expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${clientTicket}`])).toEqual({
      ok: false,
      status: 403,
    });
    const otherHost = h.ticket({ sub: USER, role: 'client', hostId: randomUUID(), deviceId: randomUUID() });
    expect(await h.connect(`/v1/client?hostId=${hostId}`, [RELAY_SUBPROTOCOL, `ticket.${otherHost}`])).toEqual({
      ok: false,
      status: 403,
    });
  });

  it('accepts a ticket once only', async () => {
    const h = await start();
    const ticket = h.ticket({ sub: USER, role: 'host', hostId: randomUUID() });
    const first = await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket}`]);
    expect(first.ok).toBe(true);
    expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({ ok: false, status: 401 });
  });

  it('echoes only the relay subprotocol, never the ticket', async () => {
    const h = await start();
    const peer = await h.host(USER, randomUUID());
    expect(peer.ws.protocol).toBe(RELAY_SUBPROTOCOL);
  });

  it('rate limits connection attempts per account', async () => {
    const h = await start({ connectAttemptsPerAccount: { burst: 2, refillPerSecond: 0.001 } });
    await h.host(USER, randomUUID());
    await h.host(USER, randomUUID());
    const ticket = h.ticket({ sub: USER, role: 'host', hostId: randomUUID() });
    expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({ ok: false, status: 429 });
    // Another account is unaffected.
    await h.host(OTHER_USER, randomUUID());
  });

  it('caps open sockets per account with 429 and frees the slot on close', async () => {
    const h = await start({ maxSocketsPerAccount: 2 });
    const first = await h.host(USER, randomUUID());
    await h.host(USER, randomUUID());
    const ticket = h.ticket({ sub: USER, role: 'host', hostId: randomUUID() });
    expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({ ok: false, status: 429 });
    await h.host(OTHER_USER, randomUUID());
    first.ws.close(1000);
    await first.closed;
    await until(() => h.relay.stats().sockets === 2);
    await h.host(USER, randomUUID());
  });

  it('refuses upgrades beyond the per-task connection cap with 503', async () => {
    const h = await start({ maxConnections: 1 });
    await h.host(USER, randomUUID());
    const ticket = h.ticket({ sub: USER, role: 'host', hostId: randomUUID() });
    expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket}`])).toEqual({ ok: false, status: 503 });
  });
});

describe('without ticket keys', () => {
  it('stays healthy and refuses every upgrade with 503, even a well-signed ticket', async () => {
    const logs: RelayLogEvent[] = [];
    const relay = createRelayServer({ publicKeys: [], env: TEST_ENV, logger: event => logs.push(event) });
    try {
      const port = await relay.listen(0, '127.0.0.1');
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      const ticket = createTicketSigner().mint({ env: TEST_ENV, sub: USER, role: 'host', hostId: randomUUID() });
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/host`, [RELAY_SUBPROTOCOL, `ticket.${ticket}`]);
        ws.once('open', () => reject(new Error('upgrade accepted without keys')));
        ws.once('unexpected-response', (request, response) => {
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
      });
      expect(status).toBe(503);
      expect(logs).toContainEqual({ event: 'listening', port, ticketKeys: 0 });
      expect(logs).toContainEqual({ event: 'reject', status: 503, reason: 'notConfigured', userId: undefined });
    } finally {
      await relay.shutdown();
    }
  });
});

describe('routing', () => {
  it('tells a client its host is offline, then closes with 4404', async () => {
    const h = await start();
    const client = await h.client(USER, randomUUID());
    expect(await client.nextControl()).toEqual({ t: 'hostOffline' });
    expect(await client.closed).toEqual({ code: CloseCode.hostOffline });
  });

  it('opens a channel on the host and carries data both ways', async () => {
    const h = await start();
    const hostId = randomUUID();
    const deviceId = randomUUID();
    const host = await h.host(USER, hostId);
    const client = await h.client(USER, hostId, deviceId);

    expect(await host.nextControl()).toEqual({ t: 'open', ch: 1, deviceId });

    const toHost = randomBytes(1000);
    client.ws.send(toHost);
    expect((await host.nextBinary()).equals(prefixChannel(1, toHost))).toBe(true);

    const toClient = randomBytes(1000);
    host.ws.send(prefixChannel(1, toClient));
    expect((await client.nextBinary()).equals(toClient)).toBe(true);
  });

  it('keeps channels apart and never reuses a channel id on a host socket', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const first = await h.client(USER, hostId);
    expect(await host.nextControl()).toMatchObject({ t: 'open', ch: 1 });
    const second = await h.client(USER, hostId);
    expect(await host.nextControl()).toMatchObject({ t: 'open', ch: 2 });

    host.ws.send(prefixChannel(2, Buffer.from('for-second')));
    expect((await second.nextBinary()).toString()).toBe('for-second');
    expect(first.pending()).toBe(0);

    first.ws.close(1000);
    expect(await host.nextControl()).toEqual({ t: 'close', ch: 1, code: 1000 });
    await h.client(USER, hostId);
    expect(await host.nextControl()).toMatchObject({ t: 'open', ch: 3 });
  });

  it('closes a channel with the code the host gives', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const client = await h.client(USER, hostId);
    await host.nextControl();
    host.sendControl({ t: 'close', ch: 1, code: 4403 });
    expect(await client.closed).toEqual({ code: 4403 });
    // The relay does not echo the host's own close back to it.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(host.pending()).toBe(0);
  });

  it('ignores host data for a channel that is already gone', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    host.ws.send(prefixChannel(77, Buffer.from('late')));
    host.sendControl({ t: 'ping' });
    expect(await host.nextControl()).toEqual({ t: 'pong' });
  });

  it('closes a host that sends a binary frame too short to hold a channel id', async () => {
    const h = await start();
    const host = await h.host(USER, randomUUID());
    host.ws.send(Buffer.from([1, 2]));
    expect(await host.closed).toEqual({ code: CloseCode.protocolError });
  });

  it('tells every client when its host leaves', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const clients = [await h.client(USER, hostId), await h.client(USER, hostId)];
    host.ws.close(1000);
    for (const client of clients) {
      expect(await client.nextControl()).toEqual({ t: 'hostOffline' });
      expect(await client.closed).toEqual({ code: CloseCode.hostOffline });
    }
  });

  it('replaces an older host socket for the same host with a newer one (4409)', async () => {
    const h = await start();
    const hostId = randomUUID();
    const older = await h.host(USER, hostId);
    const olderClient = await h.client(USER, hostId);
    const newer = await h.host(USER, hostId);
    expect(await older.closed).toEqual({ code: CloseCode.replaced });
    expect(await olderClient.closed).toEqual({ code: CloseCode.hostOffline });

    const client = await h.client(USER, hostId);
    expect(await newer.nextControl()).toMatchObject({ t: 'open', ch: 1 });
    client.ws.send(Buffer.from('hello'));
    expect((await newer.nextBinary()).subarray(4).toString()).toBe('hello');
  });

  it('never routes across accounts, even for the same hostId', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const stranger = await h.client(OTHER_USER, hostId);
    expect(await stranger.nextControl()).toEqual({ t: 'hostOffline' });
    expect(await stranger.closed).toEqual({ code: CloseCode.hostOffline });
    expect(host.pending()).toBe(0);
  });

  it('answers presence for the caller own hosts only', async () => {
    const h = await start();
    const mine = randomUUID();
    const offline = randomUUID();
    const theirs = randomUUID();
    await h.host(USER, mine);
    await h.host(OTHER_USER, theirs);
    const client = await h.client(USER, mine);
    client.sendControl({ t: 'presence', hostIds: [mine, offline, theirs] });
    expect(await client.nextControl()).toEqual({ t: 'presence', online: [mine] });
  });
});

describe('limits', () => {
  it('caps channels per host (4429)', async () => {
    const h = await start({ maxChannelsPerHost: 2 });
    const hostId = randomUUID();
    await h.host(USER, hostId);
    await h.client(USER, hostId);
    await h.client(USER, hostId);
    const third = await h.client(USER, hostId);
    expect(await third.closed).toEqual({ code: CloseCode.limit });
  });

  it('caps client sockets per device across hosts and frees the slot on close (4429)', async () => {
    const h = await start({ maxClientSocketsPerDevice: 2 });
    const deviceId = randomUUID();
    const [hostA, hostB] = [randomUUID(), randomUUID()];
    await h.host(USER, hostA);
    await h.host(USER, hostB);
    const first = await h.client(USER, hostA, deviceId);
    await h.client(USER, hostB, deviceId);
    const third = await h.client(USER, hostA, deviceId);
    expect(await third.closed).toEqual({ code: CloseCode.limit });

    first.ws.close(1000);
    await first.closed;
    const again = await h.client(USER, hostB, deviceId);
    again.sendControl({ t: 'ping' });
    expect(await again.nextControl()).toEqual({ t: 'pong' });
  });

  it('closes a peer that sends a frame over the size cap (1009)', async () => {
    const h = await start();
    const hostId = randomUUID();
    await h.host(USER, hostId);
    const client = await h.client(USER, hostId);
    client.ws.send(Buffer.alloc(65_600 - 4 + 1));
    expect(await client.closed).toEqual({ code: CloseCode.tooBig });
  });

  it('carries a frame of exactly the size cap', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const client = await h.client(USER, hostId);
    await host.nextControl();
    const payload = randomBytes(65_600 - 4);
    client.ws.send(payload);
    const framed = await host.nextBinary();
    expect(framed.length).toBe(65_600);
    host.ws.send(framed);
    expect((await client.nextBinary()).equals(payload)).toBe(true);
  });

  it('closes a channel whose receiver does not drain (4413) and tells the host', async () => {
    const h = await start({ maxQueuedBytesPerSocket: 256 * 1024 });
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const slow = await h.client(USER, hostId);
    await host.nextControl();
    slow.ws.pause();
    const chunk = prefixChannel(1, Buffer.alloc(60_000));
    for (let i = 0; i < 2_000; i += 1) host.ws.send(chunk);
    expect(await host.nextControl()).toEqual({ t: 'close', ch: 1, code: CloseCode.backpressure });
    slow.ws.resume();
    expect((await slow.closed).code).toBe(CloseCode.backpressure);
  });

  it('closes the sending channel, not the host, when the host does not drain (4413)', async () => {
    const h = await start({ maxQueuedBytesPerSocket: 256 * 1024 });
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const fast = await h.client(USER, hostId);
    await host.nextControl();
    host.ws.pause();
    const chunk = Buffer.alloc(60_000);
    for (let i = 0; i < 2_000; i += 1) fast.ws.send(chunk);
    expect((await fast.closed).code).toBe(CloseCode.backpressure);
    host.ws.resume();
    expect(host.ws.readyState).toBe(WebSocket.OPEN);
    host.sendControl({ t: 'ping' });
    let message = await host.next(5_000);
    while (message.binary) message = await host.next(5_000);
    expect(JSON.parse(message.data.toString())).toEqual({ t: 'close', ch: 1, code: CloseCode.backpressure });
  });

  it('does not count a refused socket against its device', async () => {
    const h = await start({ maxClientSocketsPerDevice: 2 });
    const hostId = randomUUID();
    const deviceId = randomUUID();
    await h.host(USER, hostId);
    await h.client(USER, hostId, deviceId);
    await h.client(USER, hostId, deviceId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await h.client(USER, hostId, deviceId);
      expect(await refused.closed).toEqual({ code: CloseCode.limit });
    }
  });

  it('closes a peer that sends a control message over the size cap (1009)', async () => {
    const h = await start({ maxControlMessageBytes: 1024 });
    const host = await h.host(USER, randomUUID());
    host.sendControl({ t: 'reauth', ticket: 'x'.repeat(2048) });
    expect(await host.closed).toEqual({ code: CloseCode.tooBig });
  });

  it('closes a peer that sends invalid UTF-8 as text (1007)', async () => {
    const h = await start();
    const host = await h.host(USER, randomUUID());
    host.ws.send(Buffer.from([0xff, 0xfe]), { binary: false });
    expect(await host.closed).toEqual({ code: CloseCode.invalidPayload });
    await until(() => h.logs.some(event => event.event === 'disconnect'));
    expect(h.logs).toContainEqual(expect.objectContaining({ event: 'disconnect', code: CloseCode.invalidPayload }));
  });

  it('closes a socket that floods control messages (4429)', async () => {
    const h = await start({ controlMessagesPerSocket: { burst: 5, refillPerSecond: 0.001 } });
    const host = await h.host(USER, randomUUID());
    for (let i = 0; i < 10; i += 1) host.sendControl({ t: 'ping' });
    expect(await host.closed).toEqual({ code: CloseCode.limit });
  });

  it('closes a socket that sends a malformed or unknown control message (1002)', async () => {
    const h = await start();
    for (const bad of ['not json', '{"t":"open","ch":1}', '{"t":"ping","extra":true}']) {
      const host = await h.host(USER, randomUUID());
      host.ws.send(bad);
      expect(await host.closed).toEqual({ code: CloseCode.protocolError });
    }
  });

  it('caps the host ids one presence query may ask about', async () => {
    const h = await start({ maxPresenceHostIds: 2 });
    const hostId = randomUUID();
    await h.host(USER, hostId);
    const client = await h.client(USER, hostId);
    client.sendControl({ t: 'presence', hostIds: [randomUUID(), randomUUID(), randomUUID()] });
    expect(await client.closed).toEqual({ code: CloseCode.limit });
  });
});

describe('liveness', () => {
  it('drops a peer that leaves pings unanswered', async () => {
    const h = await start({ pingIntervalMs: 40, maxMissedPings: 2 });
    const hostId = randomUUID();
    const ticket = h.ticket({ sub: USER, role: 'host', hostId });
    const result = await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket}`], { autoPong: false });
    if (!result.ok) throw new Error('upgrade refused');
    expect((await result.peer.closed).code).toBe(1006);
    await until(() => h.logs.some(event => event.event === 'disconnect'));
    expect(h.logs).toContainEqual(expect.objectContaining({ event: 'disconnect', initiator: 'relay', code: 1006 }));
  });

  it('keeps a peer that answers pings', async () => {
    const h = await start({ pingIntervalMs: 40, maxMissedPings: 2 });
    const host = await h.host(USER, randomUUID());
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(host.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('works with the runtime built-in WebSocket client, which answers pings itself', async () => {
    const h = await start({ pingIntervalMs: 40, maxMissedPings: 2 });
    const hostId = randomUUID();
    const ticket = h.ticket({ sub: USER, role: 'host', hostId });
    const socket = new globalThis.WebSocket(`ws://127.0.0.1:${h.port}/v1/host`, [
      RELAY_SUBPROTOCOL,
      `ticket.${ticket}`,
    ]);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve);
      socket.addEventListener('error', reject);
    });
    expect(socket.protocol).toBe(RELAY_SUBPROTOCOL);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(socket.readyState).toBe(globalThis.WebSocket.OPEN);
    socket.close();
  });
});

describe('reauth', () => {
  it('closes a socket that does not reauth in time (4401)', async () => {
    const h = await start({ reauthIntervalMs: 100, sweepIntervalMs: 20 });
    const host = await h.host(USER, randomUUID());
    expect(await host.closed).toEqual({ code: CloseCode.unauthorized });
  });

  it('extends a socket that presents a fresh ticket for the same identity', async () => {
    const h = await start({ reauthIntervalMs: 300, sweepIntervalMs: 20 });
    const hostId = randomUUID();
    const deviceId = randomUUID();
    const host = await h.host(USER, hostId);
    const client = await h.client(USER, hostId, deviceId);
    await host.nextControl();
    for (let round = 0; round < 3; round += 1) {
      await new Promise(resolve => setTimeout(resolve, 150));
      host.sendControl({ t: 'reauth', ticket: h.ticket({ sub: USER, role: 'host', hostId }) });
      expect(await host.nextControl()).toEqual({ t: 'reauthOk' });
      client.sendControl({ t: 'reauth', ticket: h.ticket({ sub: USER, role: 'client', hostId, deviceId }) });
      expect(await client.nextControl()).toEqual({ t: 'reauthOk' });
    }
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  it.each([
    ['another account', { sub: OTHER_USER }],
    ['another host', { hostId: randomUUID() }],
    ['another device', { deviceId: randomUUID() }],
    ['another role', { role: 'host' as const }],
    ['an expired ticket', { expiresIn: -120 }],
  ])('closes a socket that reauths with %s (4401)', async (_label, change) => {
    const h = await start();
    const hostId = randomUUID();
    const deviceId = randomUUID();
    await h.host(USER, hostId);
    const client = await h.client(USER, hostId, deviceId);
    client.sendControl({ t: 'reauth', ticket: h.ticket({ sub: USER, role: 'client', hostId, deviceId, ...change }) });
    expect(await client.closed).toEqual({ code: CloseCode.unauthorized });
  });

  it('asks a socket to come back later when the ticket store is full (1013)', async () => {
    const h = await start({ maxTrackedTicketIds: 1 });
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    host.sendControl({ t: 'reauth', ticket: h.ticket({ sub: USER, role: 'host', hostId }) });
    expect(await host.closed).toEqual({ code: CloseCode.tryAgainLater });
  });

  it('refuses a reauth ticket that was already used', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const ticket = h.ticket({ sub: USER, role: 'host', hostId });
    host.sendControl({ t: 'reauth', ticket });
    expect(await host.nextControl()).toEqual({ t: 'reauthOk' });
    host.sendControl({ t: 'reauth', ticket });
    expect(await host.closed).toEqual({ code: CloseCode.unauthorized });
  });
});

describe('shutdown', () => {
  it('turns health to 503 and closes every socket with 1001', async () => {
    const h = await start();
    const hostId = randomUUID();
    const host = await h.host(USER, hostId);
    const client = await h.client(USER, hostId);
    const stopping = h.relay.shutdown();
    expect((await fetch(`http://127.0.0.1:${h.port}/health`)).status).toBe(503);
    expect((await host.closed).code).toBe(CloseCode.goingAway);
    expect((await client.closed).code).toBe(CloseCode.goingAway);
    await stopping;
    expect(h.relay.stats()).toEqual({ sockets: 0, hosts: 0, clients: 0 });
  });
});

describe('logging', () => {
  it('logs routing metadata only: no payload byte, ticket or unexpected field', async () => {
    const h = await start();
    const hostId = randomUUID();
    const deviceId = randomUUID();
    const host = await h.host(USER, hostId);
    const clientTicket = h.ticket({ sub: USER, role: 'client', hostId, deviceId });
    const result = await h.connect(`/v1/client?hostId=${hostId}`, [RELAY_SUBPROTOCOL, `ticket.${clientTicket}`]);
    if (!result.ok) throw new Error('upgrade refused');
    const client = result.peer;
    await host.nextControl();

    // A distinctive payload in every encoding a careless logger might use.
    const marker = Buffer.from('PAYLOAD-MARKER-7f3a9c-do-not-log');
    client.ws.send(marker);
    await host.nextBinary();
    host.ws.send(prefixChannel(1, marker));
    await client.nextBinary();
    client.ws.close(1000);
    await client.closed;
    host.ws.close(1000);
    await host.closed;
    await until(() => h.logs.filter(event => event.event === 'disconnect').length === 2);

    const serialized = JSON.stringify(h.logs);
    for (const encoding of ['utf8', 'hex', 'base64', 'base64url'] as const) {
      expect(serialized).not.toContain(marker.toString(encoding));
    }
    expect(serialized).not.toContain(clientTicket);
    expect(serialized).not.toContain(clientTicket.split('.')[2]);

    const allowed = new Set([
      'event',
      'role',
      'userId',
      'hostId',
      'deviceId',
      'code',
      'initiator',
      'durationMs',
      'bytesIn',
      'bytesOut',
      'messagesIn',
      'messagesOut',
      'status',
      'reason',
      'port',
      'ticketKeys',
      'sockets',
    ]);
    for (const event of h.logs) {
      for (const key of Object.keys(event)) expect(allowed).toContain(key);
    }
    expect(h.logs).toContainEqual({
      event: 'disconnect',
      role: 'client',
      userId: USER,
      hostId,
      deviceId,
      code: 1000,
      initiator: 'peer',
      durationMs: expect.any(Number),
      bytesIn: marker.length + 0,
      bytesOut: marker.length,
      messagesIn: 1,
      messagesOut: 1,
    });
  });
});
