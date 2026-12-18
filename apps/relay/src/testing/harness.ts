import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { RelayLimits } from '../limits.ts';
import type { RelayLogEvent } from '../log.ts';
import { RELAY_SUBPROTOCOL } from '../protocol.ts';
import { type RelayServer, createRelayServer } from '../server.ts';
import { type TicketInput, type TicketSigner, createTicketSigner } from './ticketSigner.ts';

/**
 * A relay on an ephemeral loopback port plus peers that speak its wire protocol, for the
 * integration tests and the capacity measurement.
 */
export const TEST_ENV = 'https://relay-test.example.test';

export type Received = { binary: boolean; data: Buffer };

export class TestPeer {
  readonly ws: WebSocket;
  readonly closed: Promise<{ code: number }>;
  readonly #inbox: Received[] = [];
  readonly #waiters: Array<(message: Received) => void> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data, isBinary) => {
      const message = { binary: isBinary, data: Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer) };
      const waiter = this.#waiters.shift();
      if (waiter) waiter(message);
      else this.#inbox.push(message);
    });
    this.closed = new Promise(resolve => ws.once('close', code => resolve({ code })));
  }

  next(timeoutMs = 2_000): Promise<Received> {
    const queued = this.#inbox.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no message within timeout')), timeoutMs);
      this.#waiters.push(message => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  async nextControl(): Promise<Record<string, unknown>> {
    const message = await this.next();
    if (message.binary) throw new Error('expected a control message, got binary');
    return JSON.parse(message.data.toString('utf8')) as Record<string, unknown>;
  }

  async nextBinary(): Promise<Buffer> {
    const message = await this.next();
    if (!message.binary) throw new Error(`expected binary, got control ${message.data.toString('utf8')}`);
    return message.data;
  }

  sendControl(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  pending(): number {
    return this.#inbox.length;
  }
}

export type ConnectResult = { ok: true; peer: TestPeer } | { ok: false; status: number };

export type Harness = {
  relay: RelayServer;
  port: number;
  signer: TicketSigner;
  logs: RelayLogEvent[];
  ticket(input: Omit<TicketInput, 'env'> & { env?: string }): string;
  connect(path: string, protocols: string[], options?: WebSocket.ClientOptions): Promise<ConnectResult>;
  host(userId: string, hostId: string): Promise<TestPeer>;
  client(userId: string, hostId: string, deviceId?: string): Promise<TestPeer>;
  pair(userId: string, rendezvousId: string): Promise<TestPeer>;
  /** Raw pairing connect, for asserting refusals. */
  connectPair(userId: string, rendezvousId: string): Promise<ConnectResult>;
  close(): Promise<void>;
};

export async function startHarness(limits: Partial<RelayLimits> = {}): Promise<Harness> {
  const signer = createTicketSigner();
  const logs: RelayLogEvent[] = [];
  const relay = createRelayServer({
    publicKeys: [signer.publicKey],
    env: TEST_ENV,
    limits,
    logger: event => logs.push(event),
    shutdownGraceMs: 500,
  });
  const port = await relay.listen(0, '127.0.0.1');
  const peers: WebSocket[] = [];

  const ticket: Harness['ticket'] = input => signer.mint({ env: TEST_ENV, ...input });

  const connect: Harness['connect'] = (path, protocols, options) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, options);
      peers.push(ws);
      const peer = new TestPeer(ws);
      ws.once('open', () => resolve({ ok: true, peer }));
      ws.once('unexpected-response', (request, response) => {
        resolve({ ok: false, status: response.statusCode ?? 0 });
        request.destroy();
      });
      ws.once('error', error => {
        if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) reject(error);
      });
    });

  const mustConnect = async (path: string, protocols: string[]) => {
    const result = await connect(path, protocols);
    if (!result.ok) throw new Error(`upgrade refused with ${result.status}`);
    return result.peer;
  };

  return {
    relay,
    port,
    signer,
    logs,
    ticket,
    connect,
    host: (userId, hostId) =>
      mustConnect('/v1/host', [RELAY_SUBPROTOCOL, `ticket.${ticket({ sub: userId, role: 'host', hostId })}`]),
    client: (userId, hostId, deviceId = randomUUID()) =>
      mustConnect(`/v1/client?hostId=${hostId}`, [
        RELAY_SUBPROTOCOL,
        `ticket.${ticket({ sub: userId, role: 'client', hostId, deviceId })}`,
      ]),
    pair: (userId, rendezvousId) =>
      mustConnect(`/v1/pair?r=${rendezvousId}`, [RELAY_SUBPROTOCOL, `ticket.${ticket({ sub: userId, role: 'pair' })}`]),
    connectPair: (userId, rendezvousId) =>
      connect(`/v1/pair?r=${rendezvousId}`, [RELAY_SUBPROTOCOL, `ticket.${ticket({ sub: userId, role: 'pair' })}`]),
    async close() {
      for (const ws of peers) ws.terminate();
      await relay.shutdown();
    },
  };
}
