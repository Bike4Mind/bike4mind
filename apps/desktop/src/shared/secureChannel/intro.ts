import { INTRO_LABEL, INTRO_SECRET_BYTES, KEY_BYTES } from './constants';
import { constantTimeEqual, hmacSha256, utf8 } from './primitives';

/** A host id as `host/hostIdentity.ts` makes it: a lowercase canonical UUID, so concatenations stay unambiguous. */
const HOST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isHostId(value: string): boolean {
  return HOST_ID_PATTERN.test(value);
}

export function hostIdBytes(hostId: string): Uint8Array {
  if (!isHostId(hostId)) throw new TypeError('hostId must be a lowercase canonical UUID');
  return utf8(hostId);
}

/**
 * The intro a Desktop hands a host for a device: `HMAC-SHA256(introSecret, "b4m-intro/1" ||
 * hostId || hostPublicKey)`. Not secret; it lets the device pin `hostPublicKey` for `hostId`
 * because only a holder of the intro secret could have made it.
 */
export function computeIntro(introSecret: Uint8Array, hostId: string, hostPublicKey: Uint8Array): Uint8Array {
  if (introSecret.byteLength !== INTRO_SECRET_BYTES) throw new TypeError('introSecret must be 32 bytes');
  if (hostPublicKey.byteLength !== KEY_BYTES) throw new TypeError('hostPublicKey must be 32 bytes');
  return hmacSha256(introSecret, utf8(INTRO_LABEL), hostIdBytes(hostId), hostPublicKey);
}

/** Constant-time check of a presented intro. */
export function verifyIntro(
  introSecret: Uint8Array,
  hostId: string,
  hostPublicKey: Uint8Array,
  intro: Uint8Array
): boolean {
  return constantTimeEqual(computeIntro(introSecret, hostId, hostPublicKey), intro);
}
