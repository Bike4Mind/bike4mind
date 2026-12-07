import { type KeyObject, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { TicketRole } from '../ticket.ts';

/**
 * Mints relay tickets for tests and local development, with a key pair generated in memory. The
 * production signer lives in the backend; this mirrors its wire format (compact JWS, ES256) so the
 * relay can be exercised without it. Never used by the relay itself.
 */
export type TicketInput = {
  sub: string;
  role: TicketRole;
  env: string;
  hostId?: string;
  deviceId?: string;
  /** Seconds from now; defaults to 60. */
  expiresIn?: number;
  jti?: string;
  /** Extra or overriding claims and header fields, for negative tests. */
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
};

export type TicketSigner = {
  publicKey: KeyObject;
  privateKey: KeyObject;
  mint(input: TicketInput): string;
};

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signTicket(privateKey: KeyObject, input: TicketInput, nowMs = Date.now()): string {
  const header = encode({ alg: 'ES256', typ: 'JWT', ...input.header });
  const claims = encode({
    sub: input.sub,
    role: input.role,
    env: input.env,
    ...(input.hostId ? { hostId: input.hostId } : {}),
    ...(input.deviceId ? { deviceId: input.deviceId } : {}),
    exp: Math.floor(nowMs / 1000) + (input.expiresIn ?? 60),
    jti: input.jti ?? randomUUID(),
    ...input.claims,
  });
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${claims}.${signature.toString('base64url')}`;
}

export function createTicketSigner(keys?: { publicKey: KeyObject; privateKey: KeyObject }): TicketSigner {
  const pair = keys ?? generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    mint: input => signTicket(pair.privateKey, input),
  };
}
