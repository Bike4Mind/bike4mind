/**
 * @vitest-environment node
 *
 * Text-matched wiring: infra/relay.ts and infra/serviceHealthAlarms.ts are SST programs and do not
 * load outside `sst`, so the call sites are read from source; the pure settings are covered by
 * relayConfig.test.ts.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const INFRA_DIR = join(__dirname, '..');
const read = (file: string) => readFileSync(join(INFRA_DIR, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const relaySource = read('relay.ts');
const serviceBlock = (() => {
  const start = relaySource.indexOf("new sst.aws.Service('Relay'");
  const end = relaySource.indexOf('\n  });', start);
  expect(start).toBeGreaterThan(-1);
  return relaySource.slice(start, end);
})();

describe('relay service wiring', () => {
  it('serves the stage name as RELAY_ENV, which the backend signs into every ticket as `env`', () => {
    expect(serviceBlock).toContain('RELAY_ENV: $app.stage,');
  });

  it('hands the relay its ticket public keys from a secret that defaults to not-configured', () => {
    expect(relaySource).toContain("new sst.Secret('RELAY_TICKET_PUBLIC_KEYS', RELAY_TICKET_KEYS_NOT_CONFIGURED)");
    expect(serviceBlock).toContain('RELAY_TICKET_PUBLIC_KEYS: publicKeys.value,');
  });

  it('keeps the public-key secret out of the app-wide secrets every Lambda links', () => {
    expect(read('secrets.ts')).not.toContain('RELAY_TICKET_PUBLIC_KEYS');
  });

  it('declares the secret and the service only on relay stages', () => {
    expect(relaySource).toContain('const ticketPublicKeys = isRelayStage($app.stage, $dev)');
    expect(relaySource).toMatch(/export const relay =\s+deployment\.enabled && ticketPublicKeys \?/);
  });

  it('runs exactly one task: routing state is in memory', () => {
    expect(serviceBlock).toContain('scaling: { min: 1, max: 1 },');
  });

  it('listens on 443 only, with the TLS policy, idle timeout and deregistration delay applied', () => {
    expect(serviceBlock).toContain("rules: [{ listen: '443/https', forward: `${RELAY_CONTAINER_PORT}/http` }],");
    expect(serviceBlock).not.toContain('80/http');
    expect(serviceBlock).toContain('args.sslPolicy = RELAY_TLS_POLICY;');
    expect(serviceBlock).toContain('args.idleTimeout = RELAY_ALB_IDLE_TIMEOUT_SECONDS;');
    expect(serviceBlock).toContain('args.deregistrationDelay = RELAY_DEREGISTRATION_DELAY_SECONDS;');
    expect(serviceBlock).toContain("path: '/health',");
  });

  it('never runs on spot capacity', () => {
    expect(serviceBlock).not.toContain('capacity:');
  });

  it('reads its deploy env explicitly, so the deploy contract guard sees every variable', () => {
    for (const name of ['RELAY_IMAGE', 'RELAY_DOMAIN', 'RELAY_CERT_ARN']) {
      expect(relaySource).toContain(`${name}: process.env.${name},`);
    }
    const contract = JSON.parse(readFileSync(join(INFRA_DIR, 'deploy-contract.json'), 'utf8')) as {
      builtImages: { name: string; dockerfile: string; env: string }[];
    };
    expect(contract.builtImages).toContainEqual(
      expect.objectContaining({ name: 'relay', dockerfile: 'apps/relay/Dockerfile', env: 'RELAY_IMAGE' })
    );
  });

  it('is exported from infra/index.ts before the alarms that read it', () => {
    const index = read('index.ts');
    const relayAt = index.indexOf("export * from './relay';");
    expect(relayAt).toBeGreaterThan(-1);
    expect(relayAt).toBeLessThan(index.indexOf("export * from './serviceHealthAlarms';"));
  });
});

describe('relay alarms', () => {
  const alarms = read('serviceHealthAlarms.ts');

  it('adds the relay to the no-running-tasks alarms when it exists', () => {
    expect(alarms).toMatch(
      /\.\.\.\(relay\s+\? \[\s+\{\s+label: 'relay',[\s\S]*?serviceName: 'Relay',\s+service: relay\.service,/
    );
  });

  it('alarms on ALB-generated 5xx only, never on the relay refusing a connection', () => {
    expect(alarms).toContain("metricName: 'HTTPCode_ELB_5XX_Count',");
    expect(alarms).not.toContain('HTTPCode_Target_5XX_Count');
    expect(alarms).toContain('dimensions: { LoadBalancer: relay.service.nodes.loadBalancer.arnSuffix },');
  });
});
