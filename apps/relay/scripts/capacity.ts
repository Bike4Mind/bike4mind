import { fork } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { RELAY_SUBPROTOCOL } from '../src/protocol.ts';
import { signTicket } from '../src/testing/ticketSigner.ts';

/**
 * Measures relay memory per idle connection: `pnpm --filter @bike4mind/relay capacity
 * [--hosts 5000]`. The relay runs in its own process; this one opens N idle host sockets, then one
 * idle client channel per host, and reads the relay's RSS and heap after a forced GC at each step.
 */
const { values } = parseArgs({ options: { hosts: { type: 'string', default: '5000' } } });
const hostCount = Number(values.hosts);
const BATCH = 200;

type Memory = { rss: number; heapUsed: number; external: number; arrayBuffers: number };
type Reply = { t: 'ready'; port: number } | { t: 'memory'; memory: Memory; stats: unknown };

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const child = fork(join(dirname(fileURLToPath(import.meta.url)), 'capacityRelay.ts'), [], {
  execArgv: ['--expose-gc'],
  env: { ...process.env, CAPACITY_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
});

const nextReply = () => new Promise<Reply>(resolve => child.once('message', reply => resolve(reply as Reply)));
const measure = async () => {
  const reply = nextReply();
  child.send({ t: 'measure' });
  const result = await reply;
  if (result.t !== 'memory') throw new Error('unexpected reply');
  return result;
};

const ready = await nextReply();
if (ready.t !== 'ready') throw new Error('relay did not start');
const base = `ws://127.0.0.1:${ready.port}`;

const open = (path: string, ticket: string) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`${base}${path}`, [RELAY_SUBPROTOCOL, `ticket.${ticket}`], { perMessageDeflate: false });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });

const mint = (input: { role: 'host' | 'client'; hostId: string; deviceId?: string }) =>
  signTicket(privateKey, { sub: 'capacity-user', env: 'capacity', ...input });

async function inBatches<T>(items: T[], run: (item: T) => Promise<WebSocket>): Promise<WebSocket[]> {
  const sockets: WebSocket[] = [];
  for (let i = 0; i < items.length; i += BATCH) {
    sockets.push(...(await Promise.all(items.slice(i, i + BATCH).map(run))));
  }
  return sockets;
}

const hostIds = Array.from({ length: hostCount }, () => randomUUID());
const before = await measure();
await inBatches(hostIds, hostId => open('/v1/host', mint({ role: 'host', hostId })));
const withHosts = await measure();
await inBatches(hostIds, hostId =>
  open(`/v1/client?hostId=${hostId}`, mint({ role: 'client', hostId, deviceId: randomUUID() }))
);
const withClients = await measure();

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;
const perSocket = (from: Memory, to: Memory, count: number) => ({
  rss: kib((to.rss - from.rss) / count),
  heapUsed: kib((to.heapUsed - from.heapUsed) / count),
  external: kib((to.external + to.arrayBuffers - from.external - from.arrayBuffers) / count),
});

const report = {
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  hostSockets: hostCount,
  clientSockets: hostCount,
  relayStats: withClients.stats,
  baselineRss: kib(before.memory.rss),
  totalRss: kib(withClients.memory.rss),
  perIdleHostSocket: perSocket(before.memory, withHosts.memory, hostCount),
  perIdleClientChannel: perSocket(withHosts.memory, withClients.memory, hostCount),
  perIdleSocketOverall: perSocket(before.memory, withClients.memory, hostCount * 2),
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

child.send({ t: 'stop' });
await new Promise(resolve => child.once('exit', resolve));
process.exit(0);
