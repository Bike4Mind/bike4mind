/**
 * @vitest-environment node
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../../apps/relay/src/limits';
import {
  RELAY_ALB_IDLE_TIMEOUT_SECONDS,
  RELAY_CONTAINER_PORT,
  RELAY_TICKET_KEYS_NOT_CONFIGURED,
  RELAY_TLS_POLICY,
  isRelayStage,
  relaySizing,
  resolveRelayDeployment,
} from '../relayConfig';

const REPO_ROOT = join(__dirname, '..', '..');
const env = { RELAY_IMAGE: 'registry.example.test/relay:abc', RELAY_DOMAIN: 'relay.example.test' };

describe('resolveRelayDeployment', () => {
  it.each(['production', 'dev'])('stands the relay up on %s', stage => {
    const deployment = resolveRelayDeployment({ stage, isDevMode: false, env });
    expect(deployment).toEqual({
      enabled: true,
      image: env.RELAY_IMAGE,
      domain: env.RELAY_DOMAIN,
      certificateArn: undefined,
      sizing: relaySizing(stage),
    });
  });

  it.each(['pr123', 'pr-opti-42', 'shared-dev', 'someone', 'staging'])('never on %s', stage => {
    expect(resolveRelayDeployment({ stage, isDevMode: false, env })).toEqual({
      enabled: false,
      reason: 'notHostedStage',
    });
  });

  it('never under sst dev, even on a hosted stage name', () => {
    expect(isRelayStage('production', true)).toBe(false);
    expect(resolveRelayDeployment({ stage: 'dev', isDevMode: true, env })).toMatchObject({ enabled: false });
  });

  it('skips a hosted stage until RELAY_DOMAIN is set, whatever the image', () => {
    for (const RELAY_DOMAIN of [undefined, '', ' ']) {
      expect(resolveRelayDeployment({ stage: 'dev', isDevMode: false, env: { ...env, RELAY_DOMAIN } })).toEqual({
        enabled: false,
        reason: 'notProvisioned',
      });
    }
    expect(resolveRelayDeployment({ stage: 'dev', isDevMode: false, env: {} })).toEqual({
      enabled: false,
      reason: 'notProvisioned',
    });
  });

  it('refuses to deploy a provisioned stage without the image, instead of deleting the live relay', () => {
    for (const RELAY_IMAGE of [undefined, ' ']) {
      expect(() =>
        resolveRelayDeployment({ stage: 'production', isDevMode: false, env: { ...env, RELAY_IMAGE } })
      ).toThrow(/RELAY_IMAGE is not/);
    }
  });

  it('uses a provided certificate when RELAY_CERT_ARN is set', () => {
    const deployment = resolveRelayDeployment({
      stage: 'production',
      isDevMode: false,
      env: { ...env, RELAY_CERT_ARN: 'cert-placeholder' },
    });
    expect(deployment).toMatchObject({ enabled: true, certificateArn: 'cert-placeholder' });
  });
});

describe('relay load balancer settings', () => {
  it("keeps the ALB idle timeout above the relay's dead-peer window, so the relay decides when a socket is dead", () => {
    const deadPeerSeconds = (DEFAULT_LIMITS.pingIntervalMs * (DEFAULT_LIMITS.maxMissedPings + 1)) / 1000;
    expect(RELAY_ALB_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(deadPeerSeconds);
  });

  it('accepts only TLS 1.2 and above', () => {
    expect(RELAY_TLS_POLICY).toMatch(/^ELBSecurityPolicy-TLS13-1-[23]-/);
  });

  it('targets the port the relay image listens on', () => {
    const dockerfile = readFileSync(join(REPO_ROOT, 'apps/relay/Dockerfile'), 'utf8');
    expect(dockerfile).toContain(`RELAY_PORT=${RELAY_CONTAINER_PORT}`);
    expect(dockerfile).toContain(`EXPOSE ${RELAY_CONTAINER_PORT}`);
  });

  it('uses the same not-configured sentinel the relay reads as "no keys"', () => {
    const relayConfig = readFileSync(join(REPO_ROOT, 'apps/relay/src/config.ts'), 'utf8');
    expect(relayConfig).toContain(`TICKET_KEYS_NOT_CONFIGURED = '${RELAY_TICKET_KEYS_NOT_CONFIGURED}'`);
  });
});
