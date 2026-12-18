import { createCipheriv, createDecipheriv, getDiffieHellman, hkdfSync, randomBytes } from 'node:crypto';

/**
 * The Secret Service transfer encryption every secret crosses the bus under
 * (https://specifications.freedesktop.org/secret-service-spec/latest/transfer-secrets.html):
 * Diffie-Hellman on the RFC 2409 1024-bit group (Node's `modp2`), HKDF-SHA256 with no salt and
 * no info to a 128-bit key, then AES-128-CBC with PKCS#7 padding and a fresh IV per secret.
 * The `plain` algorithm is never offered.
 */
export const DH_ALGORITHM = 'dh-ietf1024-sha256-aes128-cbc-pkcs7';

const GROUP = 'modp2';
const PRIME_BYTES = 128;
const AES_KEY_BYTES = 16;
const IV_BYTES = 16;

export type TransferCipher = {
  encrypt(plain: Buffer): { iv: Buffer; value: Buffer };
  decrypt(iv: Buffer, value: Buffer): Buffer;
  /** Zero-fills the key; the cipher is unusable afterwards. */
  dispose(): void;
};

export type DhOffer = {
  publicKey: Buffer;
  /** Throws on a peer key outside the group. */
  complete(peerPublicKey: Buffer): TransferCipher;
};

export function createDhOffer(): DhOffer {
  const dh = getDiffieHellman(GROUP);
  const publicKey = dh.generateKeys();
  return {
    publicKey,
    complete(peerPublicKey) {
      if (peerPublicKey.length === 0 || peerPublicKey.length > PRIME_BYTES) {
        throw new Error('The peer key is not a group element.');
      }
      // computeSecret validates the peer key against the group and left-pads to the prime size.
      const shared = dh.computeSecret(peerPublicKey);
      try {
        const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.alloc(0), AES_KEY_BYTES));
        return createTransferCipher(key);
      } finally {
        shared.fill(0);
      }
    },
  };
}

/** Exported for the test double that plays the service's side of the exchange. */
export function createTransferCipher(key: Buffer): TransferCipher {
  let disposed = false;
  const requireKey = () => {
    if (disposed) throw new Error('The transfer cipher was disposed.');
    return key;
  };
  return {
    encrypt(plain) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-128-cbc', requireKey(), iv);
      return { iv, value: Buffer.concat([cipher.update(plain), cipher.final()]) };
    },
    decrypt(iv, value) {
      if (iv.length !== IV_BYTES) throw new Error('The secret has no valid IV.');
      const decipher = createDecipheriv('aes-128-cbc', requireKey(), iv);
      const parts = [decipher.update(value), decipher.final()];
      try {
        return Buffer.concat(parts);
      } finally {
        for (const part of parts) part.fill(0);
      }
    },
    dispose() {
      disposed = true;
      key.fill(0);
    },
  };
}
