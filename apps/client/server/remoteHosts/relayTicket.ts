import { createPrivateKey, randomUUID, type KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { RelayTicketRole } from '@bike4mind/common';

/**
 * Relay tickets: compact JWS, ES256, minted here and verified by the relay (apps/relay/src/ticket.ts),
 * which holds only the public half of the key. The claim set must stay in sync with that verifier:
 * `sub`, `role`, `hostId?`, `deviceId?`, `env`, `exp`, `jti`. The relay refuses a ticket whose `exp` is
 * more than its maximum lifetime ahead, and remembers each `jti` until expiry (single use).
 */

/** Seconds. The relay accepts at most 60 s ahead (plus its clock skew allowance). */
export const RELAY_TICKET_LIFETIME_SECONDS = 60;

export type RelayTicketClaims = {
  /** The account id. */
  sub: string;
  role: RelayTicketRole;
  /** Lowercase UUIDs, as the relay compares them. */
  hostId?: string;
  deviceId?: string;
  /** The environment the ticket is for; the relay refuses one minted for another. */
  env: string;
};

export type MintedRelayTicket = { ticket: string; expiresAt: Date };

/** True for a P-256 key, the only curve ES256 (and the relay) accepts. */
export function isEs256Key(key: KeyObject): boolean {
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
}

/**
 * Parses the configured signing key: a PEM P-256 private key, with real or `\n`-escaped newlines
 * (secret stores often flatten a PEM onto one line). Returns null for anything else, so a bad
 * value disables minting instead of signing with an unexpected key type.
 */
export function parseRelayTicketSigningKey(pem: string | undefined): KeyObject | null {
  if (!pem || pem.trim() === '') return null;
  try {
    const key = createPrivateKey(pem.replace(/\\n/g, '\n').trim());
    return isEs256Key(key) ? key : null;
  } catch {
    return null;
  }
}

export function mintRelayTicket(
  privateKey: KeyObject,
  claims: RelayTicketClaims,
  nowMs: number = Date.now()
): MintedRelayTicket {
  if (!isEs256Key(privateKey) || privateKey.type !== 'private') {
    throw new Error('relay tickets must be signed with a P-256 private key');
  }
  const exp = Math.floor(nowMs / 1000) + RELAY_TICKET_LIFETIME_SECONDS;
  const payload = {
    sub: claims.sub,
    role: claims.role,
    ...(claims.hostId !== undefined && { hostId: claims.hostId }),
    ...(claims.deviceId !== undefined && { deviceId: claims.deviceId }),
    env: claims.env,
    exp,
    jti: randomUUID(),
  };
  // noTimestamp keeps the claim set to exactly what the relay reads. jsonwebtoken emits the ES256
  // signature as raw r||s (RFC 7518 3.4), the encoding the relay verifies.
  const ticket = jwt.sign(payload, privateKey, { algorithm: 'ES256', noTimestamp: true });
  return { ticket, expiresAt: new Date(exp * 1000) };
}
