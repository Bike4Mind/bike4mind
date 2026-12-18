import { parseArgs } from 'node:util';
import { createRelayServer } from '../src/server.ts';
import { DEV_ENV, loadDevKey } from './devKey.ts';

/**
 * Runs the relay locally with a dev signing key, for building and testing hosts and clients
 * against it: `pnpm --filter @bike4mind/relay dev [--port 8787] [--env local]`. Mint tickets for
 * it with `pnpm --filter @bike4mind/relay ticket`.
 */
const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8787' },
    host: { type: 'string', default: '127.0.0.1' },
    env: { type: 'string', default: DEV_ENV },
  },
});

const { publicKey } = loadDevKey();
const relay = createRelayServer({ publicKeys: [publicKey], env: values.env });
const port = await relay.listen(Number(values.port), values.host);

process.stderr.write(
  [
    '',
    `relay listening on ws://${values.host}:${port} (env "${values.env}")`,
    `  health:  curl http://${values.host}:${port}/health`,
    '  host:    /v1/host                  ticket: pnpm --filter @bike4mind/relay ticket --role host --host-id <uuid>',
    '  client:  /v1/client?hostId=<uuid>  ticket: pnpm --filter @bike4mind/relay ticket --role client --host-id <uuid> --device-id <uuid>',
    `  subprotocols: ["b4m-relay.v1", "ticket.<ticket>"]`,
    '',
  ].join('\n')
);

const stop = async () => {
  await relay.shutdown();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
