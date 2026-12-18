import { createHmac, hkdfSync, timingSafeEqual } from 'crypto';
import { canonicalJson } from '@bike4mind/common';
import { Config } from '../utils/config';

/**
 * Stateless unsubscribe tokens for the daily lake digest: `<payload>.<mac>`, both base64url, the MAC an
 * HMAC-SHA256 over the payload text. The key is HKDF-derived from JWT_SECRET under its own label (as
 * apps/client/server/modelAccess/modelAccessTokens.ts derives its key), so no other token verifies here
 * and self-host needs no new secret. Rotating JWT_SECRET invalidates every link already sent.
 * The token for a given user and lake never changes, so old emails keep working.
 */

const KEY_LABEL = 'b4m-lake-digest-unsub/v1';
const PURPOSE = 'lake-digest-unsub';

export const LAKE_DIGEST_UNSUBSCRIBE_ALL = 'all';

export interface LakeDigestUnsubscribeScope {
  userId: string;
  /** A lake id, or `all` for every digest subscription the user holds. */
  lakeId: string;
}

let key: Buffer | undefined;
const tokenKey = (): Buffer => (key ??= Buffer.from(hkdfSync('sha256', Config.JWT_SECRET, '', KEY_LABEL, 32)));

const mac = (body: string) => createHmac('sha256', tokenKey()).update(body).digest('base64url');

export function signLakeDigestUnsubscribeToken(scope: LakeDigestUnsubscribeScope): string {
  const body = Buffer.from(canonicalJson({ userId: scope.userId, lakeId: scope.lakeId, purpose: PURPOSE })).toString(
    'base64url'
  );
  return `${body}.${mac(body)}`;
}

/** The scope of a token this server signed, or null for anything else. */
export function readLakeDigestUnsubscribeToken(token: string): LakeDigestUnsubscribeScope | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, given] = parts;
  const expected = Buffer.from(mac(body));
  const actual = Buffer.from(given);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof payload !== 'object' || payload === null) return null;
    const { userId, lakeId, purpose } = payload as Record<string, unknown>;
    if (purpose !== PURPOSE || typeof userId !== 'string' || typeof lakeId !== 'string') return null;
    return { userId, lakeId };
  } catch {
    return null;
  }
}
