import { INTRO_LABEL, INTRO_SECRET_BYTES, KEY_BYTES, MAX_KEY_EPOCH, MIN_KEY_EPOCH } from './constants';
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

/** Whether `keyEpoch` is a valid host key epoch: an unsigned 64-bit counter starting at 1. */
export function isKeyEpoch(keyEpoch: bigint): boolean {
  return keyEpoch >= MIN_KEY_EPOCH && keyEpoch <= MAX_KEY_EPOCH;
}

function keyEpochBytes(keyEpoch: bigint): Uint8Array {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(keyEpoch);
  return out;
}

/**
 * The intro a Desktop hands a host for a device: `HMAC-SHA256(introSecret, "b4m-intro/2" ||
 * hostId || hostPublicKey || keyEpoch)`, `keyEpoch` as u64 big-endian. Not secret; it lets the
 * device pin `hostPublicKey` at `keyEpoch` for `hostId` because only a holder of the intro secret
 * could have made it. Throws a TypeError for an epoch outside 1..2^64-1.
 */
export function computeIntro(
  introSecret: Uint8Array,
  hostId: string,
  hostPublicKey: Uint8Array,
  keyEpoch: bigint
): Uint8Array {
  if (introSecret.byteLength !== INTRO_SECRET_BYTES) throw new TypeError('introSecret must be 32 bytes');
  if (hostPublicKey.byteLength !== KEY_BYTES) throw new TypeError('hostPublicKey must be 32 bytes');
  if (!isKeyEpoch(keyEpoch)) throw new TypeError('keyEpoch must be in 1..2^64-1');
  return hmacSha256(introSecret, utf8(INTRO_LABEL), hostIdBytes(hostId), hostPublicKey, keyEpochBytes(keyEpoch));
}

/** Constant-time check of a presented intro. An epoch outside 1..2^64-1 never verifies. */
export function verifyIntro(
  introSecret: Uint8Array,
  hostId: string,
  hostPublicKey: Uint8Array,
  keyEpoch: bigint,
  intro: Uint8Array
): boolean {
  if (!isKeyEpoch(keyEpoch)) return false;
  return constantTimeEqual(computeIntro(introSecret, hostId, hostPublicKey, keyEpoch), intro);
}
