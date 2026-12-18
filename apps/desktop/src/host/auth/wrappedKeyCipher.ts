import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { WRAPPING_KEY_BYTES } from './wrappingKeyStore';

/**
 * Starts every blob sealed under a host wrapping key. A blob without it is one the 0600 cipher
 * wrote (UTF-8 text, see permissionProtectedCipher.ts), which this format can always tell apart:
 * stored secrets are JSON or tokens, never text that begins with this marker.
 */
const MARKER = Buffer.from('b4m-hk1', 'ascii');
const KEY_ID_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MARKER.length + KEY_ID_BYTES + NONCE_BYTES + TAG_BYTES;

export function isWrappedKeyBlob(encrypted: Buffer): boolean {
  return encrypted.subarray(0, MARKER.length).equals(MARKER);
}

/** Thrown when a blob was sealed under a key other than the one loaded. */
export class ForeignKeyError extends Error {
  override readonly name = 'ForeignKeyError';
}

/**
 * AES-256-GCM under one wrapping key. A blob is the marker, the key id (a UUID's 16 bytes), the
 * nonce, the tag, then the ciphertext; the marker and key id are the AAD, so a blob moved to
 * another key's data fails as foreign rather than as tampered.
 */
export class WrappedKeyCipher {
  private readonly keyIdBytes: Buffer;
  private readonly header: Buffer;

  constructor(
    readonly keyId: string,
    private readonly key: Buffer
  ) {
    if (key.length !== WRAPPING_KEY_BYTES) throw new Error('A wrapping key is 32 bytes.');
    this.keyIdBytes = uuidBytes(keyId);
    this.header = Buffer.concat([MARKER, this.keyIdBytes]);
  }

  encryptString(plainText: string): Buffer {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(this.header);
    const body = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    return Buffer.concat([this.header, nonce, cipher.getAuthTag(), body]);
  }

  decryptString(encrypted: Buffer): string {
    if (!isWrappedKeyBlob(encrypted) || encrypted.length < HEADER_BYTES) throw new Error('Not a host-key blob.');
    if (!encrypted.subarray(MARKER.length, MARKER.length + KEY_ID_BYTES).equals(this.keyIdBytes)) {
      throw new ForeignKeyError('This secret was sealed under a different host key.');
    }
    const nonceAt = MARKER.length + KEY_ID_BYTES;
    const decipher = createDecipheriv('aes-256-gcm', this.key, encrypted.subarray(nonceAt, nonceAt + NONCE_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(this.header);
    decipher.setAuthTag(encrypted.subarray(nonceAt + NONCE_BYTES, HEADER_BYTES));
    return Buffer.concat([decipher.update(encrypted.subarray(HEADER_BYTES)), decipher.final()]).toString('utf8');
  }

  /** Zero-fills the key; the cipher is unusable afterwards. */
  dispose(): void {
    this.key.fill(0);
  }
}

function uuidBytes(keyId: string): Buffer {
  const hex = keyId.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error('A key id is a lowercase UUID.');
  return Buffer.from(hex, 'hex');
}

/** The key id a sealed blob names in its header, or null when the blob is not one or is cut short. */
export function wrappedBlobKeyId(encrypted: Buffer): string | null {
  if (!isWrappedKeyBlob(encrypted) || encrypted.length < HEADER_BYTES) return null;
  const hex = encrypted.subarray(MARKER.length, MARKER.length + KEY_ID_BYTES).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
