/**
 * Sealed messages: one-shot encryption from a host to a paired device's static key, used for push
 * notification detail and nothing else. Authenticated by the host's static key as well as an
 * ephemeral one, so knowing a device's public key is not enough to forge one.
 *
 *   key  = HKDF-SHA256(salt = empty,
 *                      ikm  = DH(ephemeral, recipient) || DH(hostStatic, recipient),
 *                      info = "b4m-sealed/1" || hostId || ephemeralPublic || hostPublic || recipientPublic,
 *                      length = 32)
 *   out  = ephemeralPublic || ChaCha20-Poly1305(key, nonce = 12 zero bytes, ad = empty, plaintext)
 *
 * The zero nonce is safe because every message has a fresh ephemeral key, hence a fresh key.
 * Freshness (`at`) and duplicate (`hostId`, `itemId`) checks belong to the receiver's payload layer.
 */
import { KEY_BYTES, SEALED_LABEL, SEALED_OVERHEAD_BYTES } from './constants';
import { SecureChannelError } from './errors';
import { hostIdBytes } from './intro';
import {
  aeadDecrypt,
  aeadEncrypt,
  concatBytes,
  dh,
  generateKeyPair,
  hkdfSha256,
  keyPairFromPrivateKey,
  utf8,
  zeroize,
  type KeyPair,
} from './primitives';

const EMPTY = new Uint8Array(0);

/** `dh(a, b) || dh(c, d)`, wiping the first output if the second fails. */
function sharedSecrets(first: [Uint8Array, Uint8Array], second: [Uint8Array, Uint8Array]): Uint8Array {
  const one = dh(...first);
  try {
    const two = dh(...second);
    const both = concatBytes(one, two);
    zeroize(two);
    return both;
  } finally {
    zeroize(one);
  }
}

function sealedKey(
  hostId: string,
  inputKeyMaterial: Uint8Array,
  ephemeralPublic: Uint8Array,
  hostPublic: Uint8Array,
  recipientPublic: Uint8Array
): Uint8Array {
  try {
    const info = concatBytes(utf8(SEALED_LABEL), hostIdBytes(hostId), ephemeralPublic, hostPublic, recipientPublic);
    return hkdfSha256(inputKeyMaterial, info, KEY_BYTES);
  } finally {
    zeroize(inputKeyMaterial);
  }
}

export type SealOptions = {
  hostId: string;
  hostStaticPrivateKey: Uint8Array;
  recipientPublicKey: Uint8Array;
  plaintext: Uint8Array;
  /** TESTS AND VECTORS ONLY: reusing an ephemeral key with the same parties reuses the key and nonce. */
  fixedEphemeralPrivateKeyForTesting?: Uint8Array;
};

export function sealMessage(options: SealOptions): Uint8Array {
  const host = keyPairFromPrivateKey(options.hostStaticPrivateKey);
  const ephemeral: KeyPair = options.fixedEphemeralPrivateKeyForTesting
    ? keyPairFromPrivateKey(options.fixedEphemeralPrivateKeyForTesting)
    : generateKeyPair();
  try {
    const key = sealedKey(
      options.hostId,
      sharedSecrets([ephemeral.privateKey, options.recipientPublicKey], [host.privateKey, options.recipientPublicKey]),
      ephemeral.publicKey,
      host.publicKey,
      options.recipientPublicKey
    );
    const ciphertext = aeadEncrypt(key, 0n, EMPTY, options.plaintext);
    zeroize(key);
    return concatBytes(ephemeral.publicKey, ciphertext);
  } finally {
    zeroize(host.privateKey, ephemeral.privateKey);
  }
}

export type OpenSealedOptions = {
  hostId: string;
  /** The key the receiver pinned for `hostId`; never one taken from the message or the server. */
  hostPublicKey: Uint8Array;
  recipientPrivateKey: Uint8Array;
  sealed: Uint8Array;
};

/**
 * Throws `decryptFailed` for any `sealed` bytes not sealed by that host to this recipient,
 * unaltered. Caller errors (a malformed `hostId` or key) throw as themselves.
 */
export function openSealedMessage(options: OpenSealedOptions): Uint8Array {
  if (options.sealed.byteLength < SEALED_OVERHEAD_BYTES) throw new SecureChannelError('decryptFailed');
  const recipient = keyPairFromPrivateKey(options.recipientPrivateKey);
  const ephemeralPublic = options.sealed.subarray(0, KEY_BYTES);
  try {
    return openWith(options, recipient, ephemeralPublic);
  } catch (error) {
    // One outcome for every rejection, a low-order ephemeral key included.
    if (error instanceof SecureChannelError) throw new SecureChannelError('decryptFailed');
    throw error;
  } finally {
    zeroize(recipient.privateKey);
  }
}

function openWith(options: OpenSealedOptions, recipient: KeyPair, ephemeralPublic: Uint8Array): Uint8Array {
  const key = sealedKey(
    options.hostId,
    sharedSecrets([recipient.privateKey, ephemeralPublic], [recipient.privateKey, options.hostPublicKey]),
    ephemeralPublic,
    options.hostPublicKey,
    recipient.publicKey
  );
  try {
    return aeadDecrypt(key, 0n, EMPTY, options.sealed.subarray(KEY_BYTES));
  } finally {
    zeroize(key);
  }
}
