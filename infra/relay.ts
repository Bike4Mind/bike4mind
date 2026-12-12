import { STAGE_LOG_RETENTION } from './constants';
import {
  RELAY_ALB_IDLE_TIMEOUT_SECONDS,
  RELAY_CONTAINER_PORT,
  RELAY_DEREGISTRATION_DELAY_SECONDS,
  RELAY_TICKET_KEYS_NOT_CONFIGURED,
  RELAY_TLS_POLICY,
  isRelayStage,
  resolveRelayDeployment,
} from './relayConfig';
import { cluster } from './vpc';

/**
 * Relay service (apps/relay): routes end-to-end encrypted frames between a machine's b4m-host daemon
 * and its clients. It forwards ciphertext only and verifies backend-minted tickets with public keys.
 *
 * One public ALB with its own domain and one Fargate task on the shared cluster. Exactly one task:
 * routing state lives in memory, so a host and its clients must land on the same task (scale-out is
 * specified in the relay README, not built). During a rolling deploy the old and new task overlap
 * briefly; sockets on the old one are closed and reconnect to the new one.
 *
 * Production and staging (`dev`) only; never previews, shared-dev, personal stages or `sst dev`.
 * RELAY_DOMAIN switches it on per stage; until it is set the deploy skips the relay with a warning.
 * Once it is set, RELAY_IMAGE (built from infra/deploy-contract.json) is required on every deploy:
 * resolveRelayDeployment throws rather than tear a live relay down.
 *
 * Fail closed: RELAY_TICKET_PUBLIC_KEYS defaults to `not-configured`, which the relay reads as "no
 * keys": it stays healthy and answers every upgrade with 503 until the public half of
 * RELAY_TICKET_SIGNING_KEY (infra/secrets.ts) is set. No crash loop, no open door.
 *
 * Alarms (no running task, ALB 5xx) live in infra/serviceHealthAlarms.ts, which imports `relay`.
 */

const deployment = resolveRelayDeployment({
  stage: $app.stage,
  isDevMode: $dev,
  env: {
    RELAY_IMAGE: process.env.RELAY_IMAGE,
    RELAY_DOMAIN: process.env.RELAY_DOMAIN,
    RELAY_CERT_ARN: process.env.RELAY_CERT_ARN,
  },
});

if (!deployment.enabled && deployment.reason === 'notProvisioned') {
  console.warn(`Relay service skipped on stage ${$app.stage}: RELAY_DOMAIN is not set.`);
}

/**
 * Public, so not one of the app-wide `secrets` every Lambda links: declared here, on relay stages
 * only, and handed to the container as plain config. One or more PEM `PUBLIC KEY` blocks (P-256);
 * more than one lets the signing key rotate without a relay outage.
 */
const ticketPublicKeys = isRelayStage($app.stage, $dev)
  ? new sst.Secret('RELAY_TICKET_PUBLIC_KEYS', RELAY_TICKET_KEYS_NOT_CONFIGURED)
  : undefined;

function createRelay(config: Extract<typeof deployment, { enabled: true }>, publicKeys: sst.Secret) {
  const service = new sst.aws.Service('Relay', {
    cluster,
    image: config.image,
    cpu: config.sizing.cpu,
    memory: config.sizing.memory,
    scaling: { min: 1, max: 1 },
    logging: { retention: STAGE_LOG_RETENTION },
    environment: {
      // Must equal the `env` claim the backend signs into tickets: the SST stage name.
      RELAY_ENV: $app.stage,
      RELAY_TICKET_PUBLIC_KEYS: publicKeys.value,
      RELAY_PORT: String(RELAY_CONTAINER_PORT),
    },
    loadBalancer: {
      public: true,
      domain: config.certificateArn
        ? { name: config.domain, cert: config.certificateArn, dns: false }
        : { name: config.domain },
      // wss only: no port 80 listener, so nothing is ever served or redirected in the clear.
      rules: [{ listen: '443/https', forward: `${RELAY_CONTAINER_PORT}/http` }],
      health: {
        [`${RELAY_CONTAINER_PORT}/http`]: {
          path: '/health',
          interval: '15 seconds',
          timeout: '5 seconds',
          healthyThreshold: 2,
          unhealthyThreshold: 3,
        },
      },
    },
    transform: {
      loadBalancer: args => {
        args.idleTimeout = RELAY_ALB_IDLE_TIMEOUT_SECONDS;
        args.dropInvalidHeaderFields = true;
      },
      listener: args => {
        args.sslPolicy = RELAY_TLS_POLICY;
      },
      target: args => {
        args.deregistrationDelay = RELAY_DEREGISTRATION_DELAY_SECONDS;
      },
    },
  });

  return { service };
}

export const relay = deployment.enabled && ticketPublicKeys ? createRelay(deployment, ticketPublicKeys) : undefined;
