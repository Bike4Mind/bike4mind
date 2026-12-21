import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { CloseCode, RELAY_SUBPROTOCOL } from './protocol.ts';
import { type Harness, startHarness } from './testing/harness.ts';

const USER = 'user-a';
const OTHER_USER = 'user-b';
const newId = () => randomBytes(32).toString('base64url');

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

/** Two sockets on one rendezvous, both told the pair is complete. */
async function pairedSockets(h: Harness, userId = USER) {
  const id = newId();
  const first = await h.pair(userId, id);
  const second = await h.pair(userId, id);
  expect(await first.nextControl()).toEqual({ t: 'paired' });
  expect(await second.nextControl()).toEqual({ t: 'paired' });
  return { id, first, second };
}

describe('pairing rendezvous: joining', () => {
  it('tells both sockets once the second one joined, and forwards binary frames unchanged both ways', async () => {
    const h = await start();
    const { first, second } = await pairedSockets(h);

    const toSecond = randomBytes(1_000);
    first.ws.send(toSecond);
    expect(await second.nextBinary()).toEqual(toSecond);
    const toFirst = randomBytes(2_000);
    second.ws.send(toFirst);
    expect(await first.nextBinary()).toEqual(toFirst);
  });

  it('works whichever side joins first', async () => {
    const h = await start();
    const id = newId();
    const phone = await h.pair(USER, id);
    const desktop = await h.pair(USER, id);
    expect(await desktop.nextControl()).toEqual({ t: 'paired' });
    desktop.ws.send(Buffer.from('hello'));
    expect((await phone.nextControl()).t).toBe('paired');
    expect(await phone.nextBinary()).toEqual(Buffer.from('hello'));
  });

  it('closes a socket that sends binary before its peer joined (1002)', async () => {
    const h = await start();
    const early = await h.pair(USER, newId());
    early.ws.send(Buffer.from('too early'));
    expect(await early.closed).toEqual({ code: CloseCode.protocolError });
  });

  it('refuses a third socket on the code with 4411 and leaves the pair untouched', async () => {
    const h = await start();
    const { id, first, second } = await pairedSockets(h);
    const third = await h.pair(USER, id);
    expect(await third.closed).toEqual({ code: CloseCode.pairBusy });
    first.ws.send(Buffer.from('still works'));
    expect(await second.nextBinary()).toEqual(Buffer.from('still works'));
  });

  it('never joins sockets of different accounts, even on the same id', async () => {
    const h = await start();
    const id = newId();
    const mine = await h.pair(USER, id);
    const theirs = await h.pair(OTHER_USER, id);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(mine.pending()).toBe(0);
    expect(theirs.pending()).toBe(0);
    // The other account's socket took no slot of mine.
    const second = await h.pair(USER, id);
    expect(await second.nextControl()).toEqual({ t: 'paired' });
  });

  it('forwards nothing a peer sends as text, and answers ping itself', async () => {
    const h = await start();
    const { first, second } = await pairedSockets(h);
    first.sendControl({ t: 'ping' });
    expect(await first.nextControl()).toEqual({ t: 'pong' });
    first.sendControl({ t: 'presence', hostIds: [] });
    expect(await first.closed).toEqual({ code: CloseCode.protocolError });
    expect((await second.closed).code).toBe(CloseCode.pairPeerLeft);
  });
});

describe('pairing rendezvous: ending', () => {
  it('closes the other side with 4412 when one side leaves', async () => {
    const h = await start();
    const { first, second } = await pairedSockets(h);
    first.ws.close(1000);
    expect(await second.closed).toEqual({ code: CloseCode.pairPeerLeft });
  });

  it('spends a completed code: a retry on it gets 4411', async () => {
    const h = await start();
    const { id, first, second } = await pairedSockets(h);
    first.ws.close(1000);
    await second.closed;
    const retry = await h.pair(USER, id);
    expect(await retry.closed).toEqual({ code: CloseCode.pairBusy });
  });

  it('lets a waiting socket that left rejoin the same code', async () => {
    const h = await start();
    const id = newId();
    const gone = await h.pair(USER, id);
    gone.ws.close(1000);
    await gone.closed;
    const first = await h.pair(USER, id);
    const second = await h.pair(USER, id);
    expect(await first.nextControl()).toEqual({ t: 'paired' });
    expect(await second.nextControl()).toEqual({ t: 'paired' });
  });

  it('closes a lone socket with 4410 after the wait', async () => {
    const h = await start({ pairWaitMs: 150, sweepIntervalMs: 20 });
    const lone = await h.pair(USER, newId());
    expect(await lone.closed).toEqual({ code: CloseCode.pairExpired });
  });

  it('closes both sockets with 4410 when a completed pair overruns its session', async () => {
    const h = await start({ pairSessionMs: 150, sweepIntervalMs: 20 });
    const { first, second } = await pairedSockets(h);
    expect(await first.closed).toEqual({ code: CloseCode.pairExpired });
    expect(await second.closed).toEqual({ code: CloseCode.pairExpired });
  });

  it('frees the bookkeeping: no pairing sockets remain after a pair ends', async () => {
    const h = await start();
    const { first, second } = await pairedSockets(h);
    expect(h.relay.stats().pairing).toBe(2);
    first.ws.close(1000);
    await Promise.all([first.closed, second.closed]);
    await until(() => h.relay.stats().sockets === 0);
    expect(h.relay.stats().pairing).toBe(0);
  });
});

describe('pairing rendezvous: limits', () => {
  it('caps bytes and messages one socket may send (4429), ending the pair', async () => {
    const h = await start({ maxPairBytesPerSocket: 1_000, maxPairMessagesPerSocket: 3 });
    const { first, second } = await pairedSockets(h);
    first.ws.send(Buffer.alloc(600));
    first.ws.send(Buffer.alloc(600));
    first.ws.send(Buffer.alloc(600));
    expect(await first.closed).toEqual({ code: CloseCode.limit });
    expect((await second.closed).code).toBe(CloseCode.pairPeerLeft);

    const next = await pairedSockets(h);
    for (let i = 0; i < 4; i += 1) next.first.ws.send(Buffer.alloc(1));
    expect(await next.first.closed).toEqual({ code: CloseCode.limit });
  });

  it('does not count control messages against the pairing budget', async () => {
    const h = await start({ maxPairMessagesPerSocket: 3 });
    const { first, second } = await pairedSockets(h);
    for (let i = 0; i < 5; i += 1) {
      first.sendControl({ t: 'ping' });
      expect(await first.nextControl()).toEqual({ t: 'pong' });
    }
    first.ws.send(Buffer.from('still within budget'));
    expect(await second.nextBinary()).toEqual(Buffer.from('still within budget'));
  });

  it('caps one message at the binary message limit (1009)', async () => {
    const h = await start({ maxBinaryMessageBytes: 1_024 });
    const { first } = await pairedSockets(h);
    first.ws.send(Buffer.alloc(1_025));
    expect(await first.closed).toEqual({ code: CloseCode.tooBig });
  });

  it('caps pending rendezvous per account and in total (4429)', async () => {
    const h = await start({ maxPairRendezvousPerAccount: 2, maxPairRendezvous: 3 });
    await h.pair(USER, newId());
    await h.pair(USER, newId());
    expect(await (await h.pair(USER, newId())).closed).toEqual({ code: CloseCode.limit });
    await h.pair(OTHER_USER, newId());
    expect(await (await h.pair('user-c', newId())).closed).toEqual({ code: CloseCode.limit });
  });

  it('rate limits pairing attempts per account (HTTP 429)', async () => {
    const h = await start({ pairAttemptsPerAccount: { burst: 2, refillPerSecond: 0.001 } });
    await h.pair(USER, newId());
    await h.pair(USER, newId());
    expect(await h.connectPair(USER, newId())).toEqual({ ok: false, status: 429 });
    expect((await h.connectPair(OTHER_USER, newId())).ok).toBe(true);
  });
});

describe('pairing rendezvous: authentication', () => {
  it('refuses a missing or malformed id (400)', async () => {
    const h = await start();
    const protocols = [RELAY_SUBPROTOCOL, `ticket.${h.ticket({ sub: USER, role: 'pair' })}`];
    for (const path of [
      '/v1/pair',
      '/v1/pair?r=short',
      `/v1/pair?r=${'A'.repeat(65)}`,
      `/v1/pair?r=${'A'.repeat(21)}%2F`,
    ]) {
      expect(await h.connect(path, protocols)).toEqual({ ok: false, status: 400 });
    }
  });

  it('requires a ticket with role pair, and pair tickets open no other endpoint', async () => {
    const h = await start();
    const id = newId();
    const hostTicket = h.ticket({ sub: USER, role: 'host', hostId: crypto.randomUUID() });
    expect(await h.connect(`/v1/pair?r=${id}`, [RELAY_SUBPROTOCOL, `ticket.${hostTicket}`])).toEqual({
      ok: false,
      status: 403,
    });
    expect(await h.connect(`/v1/pair?r=${id}`, [RELAY_SUBPROTOCOL])).toEqual({ ok: false, status: 401 });
    const pairTicket = h.ticket({ sub: USER, role: 'pair' });
    expect(await h.connect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${pairTicket}`])).toEqual({
      ok: false,
      status: 403,
    });
  });

  it('makes a pair ticket single use', async () => {
    const h = await start();
    const protocols = [RELAY_SUBPROTOCOL, `ticket.${h.ticket({ sub: USER, role: 'pair' })}`];
    expect((await h.connect(`/v1/pair?r=${newId()}`, protocols)).ok).toBe(true);
    expect(await h.connect(`/v1/pair?r=${newId()}`, protocols)).toEqual({ ok: false, status: 401 });
  });

  it('accepts a reauth with a fresh pair ticket and refuses another identity', async () => {
    const h = await start();
    const { first } = await pairedSockets(h);
    first.sendControl({ t: 'reauth', ticket: h.ticket({ sub: USER, role: 'pair' }) });
    expect(await first.nextControl()).toEqual({ t: 'reauthOk' });
    first.sendControl({ t: 'reauth', ticket: h.ticket({ sub: OTHER_USER, role: 'pair' }) });
    expect(await first.closed).toEqual({ code: CloseCode.unauthorized });
  });
});

describe('pairing rendezvous: logging', () => {
  it('logs the account, never the rendezvous id, a payload byte or a host', async () => {
    const h = await start();
    const { id, first, second } = await pairedSockets(h);
    const marker = Buffer.from('PAIR-PAYLOAD-MARKER-5b1e-do-not-log');
    first.ws.send(marker);
    await second.nextBinary();
    first.ws.close(1000);
    await Promise.all([first.closed, second.closed]);
    await until(() => h.logs.filter(event => event.event === 'disconnect').length === 2);

    const serialized = JSON.stringify(h.logs);
    expect(serialized).not.toContain(id);
    for (const encoding of ['utf8', 'hex', 'base64', 'base64url'] as const) {
      expect(serialized).not.toContain(marker.toString(encoding));
    }
    expect(h.logs).toContainEqual({ event: 'connect', role: 'pair', userId: USER });
    expect(h.logs).toContainEqual({
      event: 'disconnect',
      role: 'pair',
      userId: USER,
      code: 1000,
      initiator: 'peer',
      durationMs: expect.any(Number),
      bytesIn: marker.length,
      bytesOut: 0 + '{"t":"paired"}'.length,
      messagesIn: 1,
      messagesOut: 1,
    });
  });
});
