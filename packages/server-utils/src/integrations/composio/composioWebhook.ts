import { createHmac, timingSafeEqual } from 'crypto';

export const COMPOSIO_WEBHOOK_TOLERANCE_SECONDS = 300;

export interface ComposioWebhookInput {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  secret: string;
  /** Epoch ms. */
  now?: number;
}

function signingKeys(secret: string): Buffer[] {
  const keys = [Buffer.from(secret, 'utf8')];
  // Standard Webhooks secrets carry a whsec_ prefix over a base64 key; the docs do not say which form Composio issues.
  if (secret.startsWith('whsec_')) keys.push(Buffer.from(secret.slice('whsec_'.length), 'base64'));
  return keys;
}

/**
 * HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{rawBody}`, base64, sent as `v1,<sig>`
 * (several may be space-separated). The timestamp (seconds) must be within the tolerance.
 */
export function verifyComposioWebhook({
  id,
  timestamp,
  signature,
  rawBody,
  secret,
  now = Date.now(),
}: ComposioWebhookInput): boolean {
  if (!id || !timestamp || !signature || !secret) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > COMPOSIO_WEBHOOK_TOLERANCE_SECONDS) return false;

  const provided = signature
    .split(' ')
    .map(entry => entry.trim())
    .filter(entry => entry.startsWith('v1,'))
    .map(entry => Buffer.from(entry.slice(3), 'base64'));
  if (provided.length === 0) return false;

  const signed = `${id}.${timestamp}.${rawBody}`;
  return signingKeys(secret).some(key => {
    const expected = createHmac('sha256', key).update(signed).digest();
    return provided.some(candidate => candidate.length === expected.length && timingSafeEqual(candidate, expected));
  });
}

export interface ComposioAccountEvent {
  type: string;
  connectedAccountId?: string;
  toolkit?: string;
  status?: string;
}

/** The fields of a delivery this app reads, or null when the body is not a JSON object. */
export function parseComposioEvent(rawBody: string): ComposioAccountEvent | null {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object') return null;
  const { type, data } = body as {
    type?: unknown;
    data?: { id?: unknown; status?: unknown; toolkit?: { slug?: unknown } };
  };
  if (typeof type !== 'string') return null;
  const pick = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    type,
    connectedAccountId: pick(data?.id),
    toolkit: pick(data?.toolkit?.slug),
    status: pick(data?.status),
  };
}
