import { type KeyObject, createPublicKey } from 'node:crypto';
import { z } from 'zod';
import { assertP256PublicKey } from './ticket.ts';

/**
 * Runtime configuration, read from the environment once at start. Invalid or missing values stop
 * the process before it listens.
 *
 * - `RELAY_ENV` (required): the environment this relay serves; a ticket's `env` claim must equal it.
 * - `RELAY_TICKET_PUBLIC_KEYS` (required): one or more PEM `PUBLIC KEY` blocks (P-256). More than
 *   one lets the backend rotate its signing key without a relay outage. Public keys only. The exact
 *   value `not-configured` (the infra default before a stage is provisioned) starts the relay with
 *   no keys: it stays healthy and refuses every connection.
 * - `RELAY_PORT` (default 8080), `RELAY_BIND_HOST` (default 0.0.0.0).
 * - `RELAY_MAX_CONNECTIONS` (optional): overrides the per-task socket cap.
 */
export type RelayConfig = {
  env: string;
  publicKeys: KeyObject[];
  port: number;
  bindHost: string;
  maxConnections: number | undefined;
};

/** Must stay in sync with the default of the relay public-key secret in `infra/relay.ts`. */
export const TICKET_KEYS_NOT_CONFIGURED = 'not-configured';

const PEM_BLOCK = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g;

const envSchema = z.object({
  RELAY_ENV: z.string().min(1),
  RELAY_TICKET_PUBLIC_KEYS: z.string().min(1),
  RELAY_PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  RELAY_BIND_HOST: z.string().min(1).default('0.0.0.0'),
  RELAY_MAX_CONNECTIONS: z.coerce.number().int().positive().optional(),
});

/** Returns no keys for the not-configured sentinel; anything else must hold at least one valid key. */
export function parsePublicKeys(pem: string): KeyObject[] {
  if (pem.trim() === TICKET_KEYS_NOT_CONFIGURED) return [];
  // Container env vars often carry PEM newlines as literal "\n".
  const normalized = pem.replace(/\\n/g, '\n');
  const blocks = normalized.match(PEM_BLOCK) ?? [];
  if (blocks.length === 0) throw new Error('RELAY_TICKET_PUBLIC_KEYS holds no PEM PUBLIC KEY block');
  return blocks.map(block => {
    const key = createPublicKey(block);
    assertP256PublicKey(key);
    return key;
  });
}

export function loadConfig(environment: Record<string, string | undefined>): RelayConfig {
  const parsed = envSchema.safeParse(environment);
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => issue.path.join('.')).join(', ');
    throw new Error(`invalid relay configuration: ${fields}`);
  }
  const values = parsed.data;
  return {
    env: values.RELAY_ENV,
    publicKeys: parsePublicKeys(values.RELAY_TICKET_PUBLIC_KEYS),
    port: values.RELAY_PORT,
    bindHost: values.RELAY_BIND_HOST,
    maxConnections: values.RELAY_MAX_CONNECTIONS,
  };
}
