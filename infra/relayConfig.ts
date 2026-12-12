/**
 * Pure settings for the relay service (infra/relay.ts). No SST globals here, so
 * infra/__tests__/relayConfig.test.ts can import it; relay.ts passes the stage and deploy env in.
 */

/** Container port; must match the relay image (apps/relay/Dockerfile, RELAY_PORT). */
export const RELAY_CONTAINER_PORT = 8080;

/**
 * The relay pings every 25 s and drops a socket after 2 missed pings (apps/relay/src/limits.ts).
 * The ALB must never be the one to cut a quiet but live socket, so its idle timeout sits well above
 * the relay's own dead-peer window. Pinned against limits.ts by the test.
 */
export const RELAY_ALB_IDLE_TIMEOUT_SECONDS = 120;

/** TLS 1.3, plus TLS 1.2 restricted to forward-secret AEAD suites for older client stacks. */
export const RELAY_TLS_POLICY = 'ELBSecurityPolicy-TLS13-1-2-Res-2021-06';

/**
 * How long a deregistered task keeps its sockets on a deploy before the ALB drops them. The relay
 * holds no state worth draining (clients resume by cursor), so this only bounds deploy time.
 */
export const RELAY_DEREGISTRATION_DELAY_SECONDS = 30;

/** ALB-generated 5xx (no healthy target, bad gateway) in 5 minutes before the alarm fires. */
export const RELAY_ELB_5XX_ALARM_THRESHOLD = 10;

/**
 * The relay's ticket-key value before a stage is provisioned. The relay starts with no keys,
 * stays healthy and refuses every connection (fail closed). Must stay in sync with
 * TICKET_KEYS_NOT_CONFIGURED in apps/relay/src/config.ts.
 */
export const RELAY_TICKET_KEYS_NOT_CONFIGURED = 'not-configured';

/** The two hosted stages (production, and `dev` which is staging): never previews, shared-dev or personal stages. */
const RELAY_STAGES: readonly string[] = ['production', 'dev'];

export type RelayDeployInput = {
  stage: string;
  /** True under `sst dev`. */
  isDevMode: boolean;
  /** The deploy env: RELAY_DOMAIN (the per-stage switch), RELAY_IMAGE, RELAY_CERT_ARN. */
  env: Record<string, string | undefined>;
};

export type RelayDeployment =
  | {
      enabled: true;
      image: string;
      domain: string;
      /** Set: an issued certificate and externally managed DNS. Unset: SST issues the cert and writes the Route 53 record. */
      certificateArn: string | undefined;
      sizing: RelaySizing;
    }
  | { enabled: false; reason: 'notHostedStage' | 'notProvisioned' };

export type RelaySizing = { cpu: '0.25 vCPU' | '0.5 vCPU'; memory: '0.5 GB' | '1 GB' };

const nonEmpty = (value: string | undefined): string | undefined => (value?.trim() ? value.trim() : undefined);

export function isRelayStage(stage: string, isDevMode: boolean): boolean {
  return !isDevMode && RELAY_STAGES.includes(stage);
}

/**
 * The relay's capacity test measured about 13 KiB RSS (4 KiB heap) per idle socket, so the
 * 20,000-socket task cap is about 260 MB; production gets headroom for bursts of in-flight frames.
 */
export function relaySizing(stage: string): RelaySizing {
  return stage === 'production' ? { cpu: '0.5 vCPU', memory: '1 GB' } : { cpu: '0.25 vCPU', memory: '0.5 GB' };
}

/**
 * Whether this deploy stands the relay up. RELAY_DOMAIN is the per-stage switch: a hosted stage
 * without it skips the relay, so the rest of the stack ships before the relay is provisioned. Once
 * the domain is set, a missing image throws: skipping then would delete a live relay, its domain
 * and its alarms on a deploy whose image export failed.
 */
export function resolveRelayDeployment({ stage, isDevMode, env }: RelayDeployInput): RelayDeployment {
  if (!isRelayStage(stage, isDevMode)) return { enabled: false, reason: 'notHostedStage' };
  const domain = nonEmpty(env.RELAY_DOMAIN);
  if (!domain) return { enabled: false, reason: 'notProvisioned' };
  const image = nonEmpty(env.RELAY_IMAGE);
  if (!image) {
    throw new Error(
      `RELAY_DOMAIN is set for stage ${stage} but RELAY_IMAGE is not: refusing to deploy without the relay image.`
    );
  }
  return {
    enabled: true,
    image,
    domain,
    certificateArn: nonEmpty(env.RELAY_CERT_ARN),
    sizing: relaySizing(stage),
  };
}
