/**
 * The cryptographic primitives the channel is built from, on Node's built-in `crypto` only:
 * X25519, AES-256-GCM (96-bit nonce, 128-bit tag), SHA-256 and HMAC-SHA256. Node-only: the
 * renderer never imports this folder (tsconfig.web.json excludes it). Everything here must also
 * run in Electron's main process, whose BoringSSL-backed `crypto` lacks some OpenSSL ciphers.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { KEY_BYTES, TAG_BYTES } from './constants';
import { SecureChannelError } from './errors';

export type KeyPair = { readonly publicKey: Uint8Array; readonly privateKey: Uint8Array };

// Fixed ASN.1 wrappers (RFC 8410) that turn a raw 32-byte X25519 key into the PKCS#8 / SPKI DER
// Node imports. 0x2b 0x65 0x6e is the X25519 OID 1.3.101.110.
const PKCS8_X25519_PREFIX = Buffer.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);
const SPKI_X25519_PREFIX = Buffer.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);

function assertLength(bytes: Uint8Array, length: number, code: 'invalidPublicKey' | 'handshakeFailed'): void {
  if (bytes.byteLength !== length) throw new SecureChannelError(code);
}

function importPrivateKey(privateKey: Uint8Array): KeyObject {
  assertLength(privateKey, KEY_BYTES, 'invalidPublicKey');
  const der = Buffer.concat([PKCS8_X25519_PREFIX, privateKey]);
  try {
    return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  } finally {
    zeroize(der);
  }
}

function importPublicKey(publicKey: Uint8Array): KeyObject {
  assertLength(publicKey, KEY_BYTES, 'invalidPublicKey');
  try {
    return createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, publicKey]), format: 'der', type: 'spki' });
  } catch {
    throw new SecureChannelError('invalidPublicKey');
  }
}

function rawPublicKey(key: KeyObject): Uint8Array {
  const der = key.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(SPKI_X25519_PREFIX.byteLength));
}

export function generateKeyPair(): KeyPair {
  const pair = generateKeyPairSync('x25519');
  const der = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
  const privateKey = new Uint8Array(der.subarray(PKCS8_X25519_PREFIX.byteLength));
  zeroize(der);
  return { publicKey: rawPublicKey(pair.publicKey), privateKey };
}

/** Derives the key pair for a raw 32-byte private key (clamping is X25519's own). */
export function keyPairFromPrivateKey(privateKey: Uint8Array): KeyPair {
  const publicKey = rawPublicKey(createPublicKey(importPrivateKey(privateKey)));
  return { publicKey, privateKey: Uint8Array.from(privateKey) };
}

/**
 * X25519. An all-zero result (a low-order public key) is refused on every platform, so a peer
 * cannot force a known shared secret.
 */
export function dh(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey: importPrivateKey(privateKey), publicKey: importPublicKey(publicKey) });
  } catch {
    // The crypto library may itself refuse the all-zero output; any import or derive failure lands here too.
    throw new SecureChannelError('invalidPublicKey');
  }
  const out = new Uint8Array(shared);
  zeroize(shared);
  if (isAllZero(out)) throw new SecureChannelError('invalidPublicKey');
  return out;
}

const AEAD_ALGORITHM = 'aes-256-gcm';

/** The 96-bit AESGCM nonce Noise uses: 32 zero bits, then the 64-bit counter big-endian. */
function noiseNonce(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

export function aeadEncrypt(key: Uint8Array, counter: bigint, ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const cipher = createCipheriv(AEAD_ALGORITHM, key, noiseNonce(counter), { authTagLength: TAG_BYTES });
  cipher.setAAD(ad);
  const body = cipher.update(plaintext);
  cipher.final();
  return concatBytes(body, cipher.getAuthTag());
}

/** Throws `decryptFailed` on any authentication failure; the tag check is the crypto library's, constant-time. */
export function aeadDecrypt(key: Uint8Array, counter: bigint, ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  if (ciphertext.byteLength < TAG_BYTES) throw new SecureChannelError('decryptFailed');
  const bodyLength = ciphertext.byteLength - TAG_BYTES;
  const decipher = createDecipheriv(AEAD_ALGORITHM, key, noiseNonce(counter), { authTagLength: TAG_BYTES });
  decipher.setAuthTag(ciphertext.subarray(bodyLength));
  decipher.setAAD(ad);
  const body = decipher.update(ciphertext.subarray(0, bodyLength));
  try {
    decipher.final();
  } catch {
    zeroize(body);
    throw new SecureChannelError('decryptFailed');
  }
  return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
}

export function sha256(...parts: Uint8Array[]): Uint8Array {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}

export function hmacSha256(key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  const mac = createHmac('sha256', key);
  for (const part of parts) mac.update(part);
  return new Uint8Array(mac.digest());
}

/**
 * Noise's HKDF (spec section 4.3): HKDF-SHA256 with `chainingKey` as salt and empty info,
 * returning two or three 32-byte outputs. Written on HMAC because Noise feeds it empty input keys.
 */
export function noiseHkdf(chainingKey: Uint8Array, inputKeyMaterial: Uint8Array, outputs: 2): [Uint8Array, Uint8Array];
export function noiseHkdf(
  chainingKey: Uint8Array,
  inputKeyMaterial: Uint8Array,
  outputs: 3
): [Uint8Array, Uint8Array, Uint8Array];
export function noiseHkdf(chainingKey: Uint8Array, inputKeyMaterial: Uint8Array, outputs: 2 | 3): Uint8Array[] {
  const tempKey = hmacSha256(chainingKey, inputKeyMaterial);
  const output1 = hmacSha256(tempKey, Uint8Array.of(0x01));
  const output2 = hmacSha256(tempKey, output1, Uint8Array.of(0x02));
  if (outputs === 2) {
    zeroize(tempKey);
    return [output1, output2];
  }
  const output3 = hmacSha256(tempKey, output2, Uint8Array.of(0x03));
  zeroize(tempKey);
  return [output1, output2, output3];
}

/** RFC 5869 HKDF-SHA256 with an empty salt, for keys outside the Noise state machine. */
export function hkdfSha256(inputKeyMaterial: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', inputKeyMaterial, new Uint8Array(0), info, length));
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  return timingSafeEqual(left, right);
}

/**
 * Overwrites key material in place. Best effort: JavaScript gives no guarantee the engine kept no
 * other copy, and keys imported into the crypto library (`KeyObject`) cannot be wiped from here.
 */
export function zeroize(...buffers: (Uint8Array | null | undefined)[]): void {
  for (const buffer of buffers) buffer?.fill(0);
}

export function isAllZero(bytes: Uint8Array): boolean {
  let accumulator = 0;
  for (const byte of bytes) accumulator |= byte;
  return accumulator === 0;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.byteLength;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const textEncoder = new TextEncoder();
export const utf8 = (text: string): Uint8Array => textEncoder.encode(text);
