import { loadConfig } from './config.ts';
import { createRelayServer } from './server.ts';

const config = loadConfig(process.env);
const relay = createRelayServer({
  publicKeys: config.publicKeys,
  env: config.env,
  limits: config.maxConnections ? { maxConnections: config.maxConnections } : {},
});
await relay.listen(config.port, config.bindHost);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await relay.shutdown();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
