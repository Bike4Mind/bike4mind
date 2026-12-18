import { createPublicKey } from 'node:crypto';
import { createRelayServer } from '../src/server.ts';

/**
 * Child process for scripts/capacity.ts: a relay with production limits except the caps the
 * measurement deliberately exceeds, reporting its own memory over IPC after a forced GC.
 */
const gc = globalThis.gc;
if (!gc || !process.send) throw new Error('run through scripts/capacity.ts (needs --expose-gc and IPC)');

const relay = createRelayServer({
  publicKeys: [createPublicKey(process.env.CAPACITY_PUBLIC_KEY ?? '')],
  env: 'capacity',
  limits: {
    maxConnections: 1_000_000,
    maxSocketsPerAccount: 1_000_000,
    connectAttemptsPerAccount: { burst: 1_000_000, refillPerSecond: 1_000_000 },
  },
  logger: () => {},
});
const port = await relay.listen(0, '127.0.0.1');
const send = process.send.bind(process);
send({ t: 'ready', port });

process.on('message', async (message: { t: string }) => {
  if (message.t === 'measure') {
    for (let i = 0; i < 3; i += 1) {
      gc();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const memory = process.memoryUsage();
    send({ t: 'memory', memory, stats: relay.stats() });
  }
  if (message.t === 'stop') {
    await relay.shutdown();
    process.exit(0);
  }
});
