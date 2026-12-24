import { createHmac, timingSafeEqual } from 'crypto';

export const COMPOSIO_STATE_MAX_AGE_MS = 10 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;

export interface ComposioStatePayload {
  userId: string;
  integration: string;
  /** Epoch ms when the flow started. */
  ts: number;
  /** Hash of the browser-binding nonce cookie (oauthFlowCookie.ts). */
  nh: string;
}

const sign = (encoded: string, secret: string) =>
  createHmac('sha256', secret).update(`composio-connect:${encoded}`).digest('base64url');

export function signComposioState(payload: ComposioStatePayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${sign(encoded, secret)}`;
}

/** The payload when the signature is valid, the flow is under ten minutes old and `nonceHash` matches; else null. */
export function verifyComposioState(
  state: unknown,
  secret: string,
  nonceHash: string | null,
  now: number = Date.now()
): ComposioStatePayload | null {
  if (typeof state !== 'string' || !nonceHash) return null;
  const [encoded, signature, extra] = state.split('.');
  if (!encoded || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(encoded, secret));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let payload: Partial<ComposioStatePayload>;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const { userId, integration, ts, nh } = payload;
  if (
    typeof userId !== 'string' ||
    typeof integration !== 'string' ||
    typeof ts !== 'number' ||
    typeof nh !== 'string'
  ) {
    return null;
  }
  if (nh !== nonceHash) return null;
  const age = now - ts;
  if (age > COMPOSIO_STATE_MAX_AGE_MS || age < -CLOCK_SKEW_MS) return null;
  return { userId, integration, ts, nh };
}
